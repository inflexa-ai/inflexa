/**
 * `composeStepSeed` — the dispatch-time seed composition.
 *
 * These tests drive the composer directly (it is a plain async function; the
 * parent wraps it in a `DBOS.runStep`, which is what makes its output
 * replay-stable). They assert on the composed STRING against real durable
 * state: a summary written to the run tree, artifact rows in the fake ledger,
 * a persisted data profile, and a working-memory row read through the real store.
 */

import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Pool } from "pg";
import { errAsync, okAsync } from "neverthrow";

import { makeLocalAuth } from "../../auth/local-auth-context.js";
import { createNoopRunCharge } from "../../billing/noop-run-charge.js";
import type { FsError } from "../../lib/fs-result.js";
import type { MemoryEntryWithState, MemoryPort } from "../../memory/port.js";
import { createPostgresMemory } from "../../memory/postgres-memory.js";
import { unusedChatProvider } from "../../providers/__fixtures__/chat-provider.js";
import { ANALYSIS_MEMORY_HEADING } from "../../prompts/briefing.js";
import { fileItem, overview, profileResult } from "../../contracts/__fixtures__/data-profile.js";
import type { DataProfileResult } from "../../contracts/data-profile.js";
import type { AnalysisStep } from "../../schemas/workflow-state.js";
import type { KnowledgeClient } from "../../tools/knowledge/client.js";
import { contractAnswer, fakeKnowledgeClient } from "../../tools/knowledge/__fixtures__/fake-client.js";
import { composeStepSeed } from "../execute-analysis.js";
import { createInMemoryCatalog, createInMemoryTemplateCatalog, testRunSetup } from "../../catalog/memory.js";
import { CredentialRefused, HostOutage, type HostFailure } from "../../catalog/sign-in.js";
import { buildCustomTemplateVersion } from "../../catalog/template-files.js";
import type { AgentCatalogs, CatalogOwner } from "../../catalog/types.js";
import type { ExecuteAnalysisDeps, ExecuteAnalysisInput } from "../execute-analysis.js";
import { singleCatalog } from "../../catalog/owner.js";
import { EMPTY_PROJECT_VIEW, type ProjectView } from "../../workspace/project-view.js";
import type { HostFiles } from "../../workspace/host-files.js";
import { memoryHost, memoryWorkspace, readAccessOver } from "../../workspace/__fixtures__/read-access.js";
import { createReadAccess } from "../../workspace/read-access.js";
import { createCapturingLogger } from "../../__tests__/setup/logger.js";
import { setupDbosForTests } from "../../__tests__/setup/dbos.js";
import { completeProfileOfSource, sourceProfileResult, startSourceProfile, viewOfSources } from "../../app/__fixtures__/session-profiles.js";
import { DATA_PROFILE_ORIENTATION_MAX_CHARS, MAX_PROJECTED_INDEX_ROOTS } from "../../app/data-profile-orientation.js";

/** A pause whose reads of the host run with no row. */
const inPlace = <T>(reads: () => Promise<T>): Promise<T> => reads();

const ANALYSIS_ID = "an-1";
const RUN_ID = "run-1";

const roots: string[] = [];

afterEach(async () => {
    await Promise.all(roots.splice(0).map((r) => rm(r, { recursive: true, force: true })));
});

async function makeWorkspace(): Promise<string> {
    const root = await mkdtemp(join(tmpdir(), "cortex-step-seed-"));
    roots.push(root);
    return root;
}

/** Write a completed step's `summary.md` beside its work directory, or at `output/summary.md` for a step of the earlier layout. */
async function writeStepSummary(
    workspaceRoot: string,
    stepId: string,
    markdown: string,
    layout: "current" | "legacy" = "current",
    runId: string = RUN_ID,
): Promise<void> {
    const dir = layout === "current" ? join(workspaceRoot, "runs", runId, stepId) : join(workspaceRoot, "runs", runId, stepId, "output");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "summary.md"), markdown, "utf8");
}

/** The one index root of the view of a session. */
const SOURCE_ID = "seed-src";

type FakeMemoryEntries = readonly MemoryEntryWithState[];

type FakeState = {
    /** The profile of the one index root of the project. */
    readonly profile?: DataProfileResult;
    /** The outputs of the steps, keyed by step id. */
    readonly artifactsByStep?: Record<string, Array<{ path: string; artifact_type: string | null }>>;
    /** The run that holds the artifacts of `artifactsByStep`. Absent: each run holds them. */
    readonly artifactsRunId?: string;
    /** Analysis memory entries. A mutable holder, thus a test can edit it between two dispatches. */
    readonly memory?: { current: FakeMemoryEntries | undefined };
    /** Make the memory read fail at the driver. */
    readonly memoryReadFails?: boolean;
};

function fakeMemoryPort(state: FakeState): MemoryPort {
    const unused = (): never => {
        throw new Error("not exercised in step-seed tests");
    };
    return {
        write: unused,
        readTurn: unused,
        readView: unused,
        recall: (input) => {
            if (state.memoryReadFails) {
                return errAsync({ type: "query_failed", op: "memory.loadAnalysisEntries", cause: new Error("connection refused") });
            }
            const entries = state.memory?.current ?? [];
            const typeFilter = input.types === undefined ? undefined : new Set(input.types);
            const hits = entries.filter((entry) => typeFilter === undefined || typeFilter.has(entry.type)).map((entry) => ({ entry, score: 1 }));
            return okAsync({ kind: "analysis", hits });
        },
    };
}

function fakePool(state: FakeState): Pool {
    // The state queries pass a config object; the working-memory store passes the text and the values apart.
    const query = (config: string | { text: string; values?: readonly unknown[] }, values?: readonly unknown[]) => {
        const q = typeof config === "string" ? { text: config, values } : config;
        const text = q.text.trim();
        if (text.includes("JOIN cortex_index_root_profiles")) {
            if (!state.profile) return Promise.resolve({ rows: [], rowCount: 0 });
            return Promise.resolve({
                rows: [
                    {
                        index_root_id: SOURCE_ID,
                        status: "completed",
                        error: null,
                        started_at: null,
                        completed_at: null,
                        has_result: true,
                        result: state.profile,
                        kept_files: 1,
                    },
                ],
                rowCount: 1,
            });
        }
        if (text.startsWith("SELECT data FROM cortex_working_memory")) {
            if (state.memoryReadFails) return Promise.reject(new Error("connection refused"));
            const data = state.memory?.current;
            return Promise.resolve(data ? { rows: [{ data }], rowCount: 1 } : { rows: [], rowCount: 0 });
        }
        if (text.startsWith("SELECT path, artifact_type")) {
            const stepId = q.values?.[2];
            const limit = q.values?.[3];
            if (typeof stepId !== "string" || typeof limit !== "number")
                return Promise.reject(new Error(`unexpected artifact-list query values: ${JSON.stringify(q.values)}`));
            if (state.artifactsRunId !== undefined && q.values?.[1] !== state.artifactsRunId) return Promise.resolve({ rows: [], rowCount: 0 });
            const rows = (state.artifactsByStep?.[stepId] ?? []).slice(0, limit);
            return Promise.resolve({ rows, rowCount: rows.length });
        }
        return Promise.resolve({ rows: [], rowCount: 0 });
    };
    return Object.assign(new Pool(), { query });
}

function deps(workspaceRoot: string, state: FakeState = {}, knowledge?: KnowledgeClient): ExecuteAnalysisDeps {
    const pool = fakePool(state);
    return {
        catalogs: singleCatalog(createInMemoryCatalog()),
        pool,
        provider: unusedChatProvider(),
        embedding: { dimensions: 3, embed: (texts) => okAsync(texts.map(() => [0, 0, 0])) },
        sandboxStepCallable: () => {
            return Promise.reject(new Error("sandboxStepCallable should not be invoked in the seed tests"));
        },
        resolveWorkspaceRoot: () => Promise.resolve(workspaceRoot),
        resolveProjectView: () => Promise.resolve(viewOfSources([{ indexRootId: SOURCE_ID, name: "Study" }])),
        readAccess: readAccessOver(workspaceRoot),
        synthesisModel: "test-synthesis-model",
        runCharge: createNoopRunCharge(),
        runAuthorizer: {
            authorize() {
                throw new Error("runAuthorizer.authorize not exercised in the seed tests");
            },
            revoke() {
                throw new Error("runAuthorizer.revoke not exercised in the seed tests");
            },
            revokeByMandateId() {
                throw new Error("runAuthorizer.revokeByMandateId not exercised in the seed tests");
            },
            suspend: () => okAsync(undefined),
            renew: () => okAsync(undefined),
        },
        memory: fakeMemoryPort(state),
        templateSource: knowledge,
    };
}

function memoryEntry(overrides: Partial<MemoryEntryWithState> & Pick<MemoryEntryWithState, "id" | "type" | "text">): MemoryEntryWithState {
    return {
        seq: 1,
        author: { kind: "person", id: "user-1" },
        at: "2026-12-17T00:00:00.000Z",
        confidence: "high",
        links: [],
        origin: "chat",
        state: "active",
        confirmed: false,
        ...overrides,
    };
}

function memoryEntries(overrides?: { readonly goal?: string; readonly constraints?: readonly MemoryEntryWithState[] }): FakeMemoryEntries {
    const goal = overrides?.goal ?? "MEMORY_GOAL";
    const constraints = overrides?.constraints ?? [
        memoryEntry({ id: "c1", seq: 2, type: "constraint", text: "USER_RULE", author: { kind: "person", id: "user-1" } }),
        memoryEntry({ id: "c2", seq: 3, type: "constraint", text: "AGENT_RULE", author: { kind: "agent", id: "conversation-agent" } }),
    ];
    return [
        ...(goal.length > 0 ? [memoryEntry({ id: "g1", seq: 1, type: "goal", text: goal })] : []),
        ...constraints,
        memoryEntry({ id: "h1", seq: 4, type: "hypothesis", text: "HYPOTHESIS_TEXT" }),
        memoryEntry({ id: "f1", seq: 5, type: "finding", text: "FINDING_TEXT", links: [{ relation: "from_run", target: "run-0" }] }),
    ];
}

function planStep(id: string, dependsOn: readonly string[] = [], grounding?: AnalysisStep["grounding"]): AnalysisStep {
    return {
        id,
        name: `NAME_${id}`,
        track: "T1",
        step_type: "analysis",
        question: `QUESTION_${id}`,
        acceptance_criteria: [`CRITERION_${id}`],
        depends_on: [...dependsOn],
        status: "pending",
        agent: "analyst",
        maxSteps: 10,
        // A step that names a template is a template step, as `submit_plan` stamps a skeleton step.
        kind: grounding?.template === undefined ? undefined : "template",
        grounding,
    };
}

const TEMPLATE_REF = "tpl-deseq2-two-group@1.0.0";

/** The part of every binding that comes from the grounding and the contract, not from the settings. */
const BINDING_BASE = {
    template: TEMPLATE_REF,
    step: "T1S2",
    claims: ["R-0001@e7d0"],
    snapshot: "sha256:71ac",
    local: contractAnswer().parameters.filter((slot) => slot.local === true),
    adaptable: contractAnswer()
        .parameters.filter((slot) => slot.adaptable)
        .map((slot) => slot.name),
};

/** A grounding on the two-group template with the settings of the procedure: one adaptable slot, one pinned slot, one name no slot carries. */
function grounded(settings: NonNullable<AnalysisStep["grounding"]>["settings"], template: string | null = TEMPLATE_REF): AnalysisStep["grounding"] {
    return {
        status: "grounded",
        snapshot: "sha256:71ac",
        claims: ["R-0001@e7d0"],
        template: template ?? undefined,
        settings,
        reason: "DESeq2 Wald per R-0001@e7d0",
    };
}

/** A grounding of {@link grounded} with the departures of the plan. */
function departed(grounding: AnalysisStep["grounding"], departures: NonNullable<AnalysisStep["grounding"]>["departures"]): AnalysisStep["grounding"] {
    if (grounding === undefined) throw new Error("the step has no grounding");
    return { ...grounding, departures };
}

const SETTINGS: NonNullable<AnalysisStep["grounding"]>["settings"] = [
    { step: "differential_expression", name: "lfc_shrink", value: "apeglm", source: "doi:10.1093/bioinformatics/bty895" },
    { step: "differential_expression", name: "alpha", value: 0.05, source: "doi:10.1186/s13059-014-0550-8" },
    { step: "enrichment", name: "inference", value: "none" },
];

function input(steps: readonly AnalysisStep[]): ExecuteAnalysisInput {
    return {
        setup: testRunSetup([...new Set(steps.map((s) => s.agent ?? "unknown"))]),
        analysisId: ANALYSIS_ID,
        planId: "pln-abcdef01",
        planSummary: "test plan",
        threadId: null,
        steps: steps.map((s) => ({ id: s.id, depends_on: s.depends_on })),
        planStepById: Object.fromEntries(steps.map((s) => [s.id, s])),
        agentByStepId: Object.fromEntries(steps.map((s) => [s.id, s.agent ?? "unknown"])),
        runSession: {
            identity: { user: "u-1", org: "org-1" },
            scope: { kind: "analysis", analysisId: ANALYSIS_ID, projectId: "p1" },
            provenance: { agentId: "executeAnalysis", callPath: ["executeAnalysis"] },
            runFrame: { runId: RUN_ID },
            auth: makeLocalAuth(),
        },
    };
}

const PROFILE = profileResult([fileItem("counts.csv", { description: "raw counts", kind: "count-matrix" })], {
    overview: overview({ summary: "bulk RNA-seq of tumour vs normal, transcriptomics" }),
});

describe("composeStepSeed", () => {
    it("carries a completed dependency's step id, summary excerpt, work dir, and artifacts into the downstream seed", async () => {
        const root = await makeWorkspace();
        await writeStepSummary(root, "T1S1", "# DE results\n\nUPSTREAM_FINDING: 412 genes differentially expressed.");

        const seed = await composeStepSeed({
            input: input([planStep("T1S1"), planStep("T1S2", ["T1S1"])]),
            stepId: "T1S2",
            runId: RUN_ID,
            deps: deps(root, {
                artifactsByStep: {
                    T1S1: [{ path: "runs/run-1/T1S1/work/de.csv", artifact_type: "output" }],
                },
            }),
        });

        expect(seed.prompt).toContain("T1S1");
        expect(seed.prompt).toContain("UPSTREAM_FINDING");
        expect(seed.prompt).toContain("analyst");
        expect(seed.prompt).toContain(`- Work directory: \`/${ANALYSIS_ID}/runs/${RUN_ID}/T1S1/work\``);
        expect(seed.prompt).toContain(`- The text above is the whole summary, from \`/${ANALYSIS_ID}/runs/${RUN_ID}/T1S1/summary.md\``);
        expect(seed.prompt).toContain(`/${ANALYSIS_ID}/runs/${RUN_ID}/T1S1/work/de.csv`);
        // And its own task + working directory.
        expect(seed.prompt).toContain("QUESTION_T1S2");
        expect(seed.prompt).toContain(`/${ANALYSIS_ID}/runs/${RUN_ID}/T1S2/work`);
        // An ungrounded step binds nothing.
        expect(seed.template?.binding).toBeUndefined();
    });

    it("hands off a dependency that a retry reused from the run that ran it", async () => {
        const root = await makeWorkspace();
        const sourceRun = "run-0";
        await writeStepSummary(root, "T1S1", "# DE results\n\nREUSED_FINDING: 412 genes.", "current", sourceRun);

        const seed = await composeStepSeed({
            input: { ...input([planStep("T1S1"), planStep("T1S2", ["T1S1"])]), reusedStepRunById: { T1S1: sourceRun } },
            stepId: "T1S2",
            runId: RUN_ID,
            deps: deps(root, {
                artifactsByStep: { T1S1: [{ path: `runs/${sourceRun}/T1S1/work/de.csv`, artifact_type: "output" }] },
                artifactsRunId: sourceRun,
            }),
        });

        expect(seed.prompt).toContain("REUSED_FINDING");
        expect(seed.prompt).toContain(`- Work directory: \`/${ANALYSIS_ID}/runs/${sourceRun}/T1S1/work\``);
        expect(seed.prompt).toContain(`- The text above is the whole summary, from \`/${ANALYSIS_ID}/runs/${sourceRun}/T1S1/summary.md\``);
        expect(seed.prompt).toContain(`/${ANALYSIS_ID}/runs/${sourceRun}/T1S1/work/de.csv`);
        // The step itself runs in the new run.
        expect(seed.prompt).toContain(`/${ANALYSIS_ID}/runs/${RUN_ID}/T1S2/work`);
    });

    it("carries the request of the plan into the seed of each step", async () => {
        const root = await makeWorkspace();
        const request = "Write `answer.json` with `verdict` one of `answer`, `insufficient`.";

        const { prompt } = await composeStepSeed({
            input: { ...input([planStep("T1S1")]), request },
            stepId: "T1S1",
            runId: RUN_ID,
            deps: deps(root),
        });

        expect(prompt).toContain("## The request of the analysis");
        expect(prompt).toContain(request);
    });

    it("carries the title of each claim of the step, and no view of another snapshot or of another step", async () => {
        const root = await makeWorkspace();
        const view = (id: string, snapshot: string, title: string) => ({
            id,
            snapshot,
            title,
            statement: `The statement of ${id}`,
            strength: "consensus",
            evidence: [],
        });

        const { prompt } = await composeStepSeed({
            input: {
                ...input([planStep("T1S2", [], grounded(SETTINGS, null))]),
                claims: [
                    view("R-0001@e7d0", "sha256:9999", "A view of another release"),
                    view("R-0001@e7d0", "sha256:71ac", "The title of R-0001"),
                    view("R-0002@e7d0", "sha256:71ac", "A claim of another step"),
                ],
            },
            stepId: "T1S2",
            runId: RUN_ID,
            deps: deps(root),
        });

        expect(prompt).toContain("  - R-0001@e7d0 (consensus): The title of R-0001");
        expect(prompt).not.toContain("A view of another release");
        expect(prompt).not.toContain("A claim of another step");
    });

    it("hands off a dependency of the earlier layout with its summary and its files in the step directory", async () => {
        const root = await makeWorkspace();
        await writeStepSummary(root, "T1S1", "LEGACY_FINDING", "legacy");

        const seed = await composeStepSeed({ input: input([planStep("T1S1"), planStep("T1S2", ["T1S1"])]), stepId: "T1S2", runId: RUN_ID, deps: deps(root) });

        expect(seed.prompt).toContain("LEGACY_FINDING");
        expect(seed.prompt).toContain(`- The text above is the whole summary, from \`/${ANALYSIS_ID}/runs/${RUN_ID}/T1S1/output/summary.md\``);
        expect(seed.prompt).toContain(`- Work directory: \`/${ANALYSIS_ID}/runs/${RUN_ID}/T1S1\``);
    });

    it("gives an independent step no upstream block", async () => {
        const root = await makeWorkspace();
        await writeStepSummary(root, "T1S1", "irrelevant sibling summary");

        const { prompt } = await composeStepSeed({
            input: input([planStep("T1S1"), planStep("T1S2")]),
            stepId: "T1S2",
            runId: RUN_ID,
            deps: deps(root),
        });

        expect(prompt).toContain("QUESTION_T1S2");
        expect(prompt).not.toContain("Upstream results");
        expect(prompt).not.toContain("T1S1");
    });

    it("names each other analysis of the project map by its root and its quoted name", async () => {
        const root = await makeWorkspace();
        const view = {
            project: { indexRoots: [] },
            output: null,
            outputsProtected: false,
            siblings: [{ analysisId: "B", name: "Cohort B", output: null, outputsProtected: false }],
        } as const;

        const { prompt } = await composeStepSeed({
            input: input([planStep("T1S1")]),
            stepId: "T1S1",
            runId: RUN_ID,
            deps: { ...deps(root), resolveProjectView: () => Promise.resolve(view) },
        });

        expect(prompt).toContain("[Project Map]");
        expect(prompt).toContain('- /B "Cohort B"');
        expect(prompt).not.toContain("More analyses of the project are readable");
    });

    it("names 50 other analyses, and states that more are readable, for a project with more analyses", async () => {
        const root = await makeWorkspace();
        const siblings = Array.from({ length: 50 }, (_, index) => ({
            analysisId: `b${index}`,
            name: `Analysis ${index}`,
            output: null,
            outputsProtected: false,
        }));

        const { prompt } = await composeStepSeed({
            input: input([planStep("T1S1")]),
            stepId: "T1S1",
            runId: RUN_ID,
            deps: {
                ...deps(root),
                resolveProjectView: () => Promise.resolve({ project: { indexRoots: [] }, output: null, outputsProtected: false, siblings }),
            },
        });

        expect(prompt.split("\n").filter((line) => line.startsWith("- /b"))).toHaveLength(50);
        expect(prompt).toContain("More analyses of the project are readable");
    });

    it("hands off a reused dependency whose folder is only in the storage of the host", async () => {
        const stored = memoryWorkspace({ "runs/run-0/T1S1/summary.md": "# DE results\n\nSTORED_FINDING: 412 genes." });

        const { prompt } = await composeStepSeed({
            input: { ...input([planStep("T1S1"), planStep("T1S2", ["T1S1"])]), reusedStepRunById: { T1S1: "run-0" } },
            stepId: "T1S2",
            runId: RUN_ID,
            deps: { ...deps(await makeWorkspace()), readAccess: stored.fs.readAccess },
        });

        expect(prompt).toContain("STORED_FINDING");
        expect(prompt).toContain(`- The text above is the whole summary, from \`/${ANALYSIS_ID}/runs/run-0/T1S1/summary.md\``);
    });

    it("names a completed dependency with no summary in any place, with its files, and logs an error", async () => {
        const root = await makeWorkspace();
        await writeStepSummary(root, "T1S1", "FIRST_DEP_SUMMARY");
        const logger = createCapturingLogger();

        const { prompt } = await composeStepSeed({
            input: input([planStep("T1S0"), planStep("T1S1"), planStep("T1S2", ["T1S0", "T1S1"])]),
            stepId: "T1S2",
            runId: RUN_ID,
            deps: { ...deps(root, { artifactsByStep: { T1S0: [{ path: "runs/run-1/T1S0/work/de.csv", artifact_type: "output" }] } }), logger },
        });

        expect(prompt).toContain("FIRST_DEP_SUMMARY");
        expect(prompt).toContain("### T1S0 (analyst)\nThis step completed, but its summary is missing. Read its files for its results.");
        expect(prompt).toContain(`- Work directory: \`/${ANALYSIS_ID}/runs/${RUN_ID}/T1S0/work\``);
        expect(prompt).toContain(`/${ANALYSIS_ID}/runs/${RUN_ID}/T1S0/work/de.csv`);
        expect(prompt).not.toContain("T1S0/summary.md");
        expect(logger.records.filter(({ level }) => level === "error").map(({ fields }) => [fields.runId, fields.stepId])).toEqual([[RUN_ID, "T1S0"]]);
    });

    /**
     * The seed of a step whose dependency has its summary in a storage that gives `answer` until the first wait of the
     * run, with the failures that the run waited for and the reasons that the log names.
     */
    function seedOverStorage(answer: HostFiles["list"]): {
        readonly seed: Promise<{ prompt: string }>;
        readonly waits: HostFailure[];
        readonly logged: () => unknown[];
    } {
        const logger = createCapturingLogger();
        const { host } = memoryHost({ [`runs/${RUN_ID}/T1S1/summary.md`]: "STORED_FINDING" });
        const waits: HostFailure[] = [];
        const list: HostFiles["list"] = (session, query) => (waits.length === 0 ? answer : host.list)(session, query);
        const waitOut = (failure: HostFailure): Promise<boolean> => {
            waits.push(failure);
            return Promise.resolve(true);
        };
        const seed = makeWorkspace().then((root) =>
            composeStepSeed({
                input: input([planStep("T1S1"), planStep("T1S2", ["T1S1"])]),
                stepId: "T1S2",
                runId: RUN_ID,
                deps: {
                    ...deps(root),
                    logger,
                    readAccess: createReadAccess({ files: { ...host, list }, resolveProjectView: () => Promise.resolve(EMPTY_PROJECT_VIEW) }),
                },
                pause: { waitOut, inPlace },
            }),
        );
        const logged = (): unknown[] => logger.records.filter(({ msg }) => msg.endsWith("the read of the summaries failed")).map(({ fields }) => fields.err);
        return { seed, waits, logged };
    }

    it.each([new HostOutage("the storage is down"), new CredentialRefused()])(
        "waits for the host when the read of a summary fails with the cause %p",
        async (cause) => {
            const { seed, waits, logged } = seedOverStorage(() => errAsync({ type: "fetch_failed", op: "storage.list", cause }));

            expect((await seed).prompt).toContain("STORED_FINDING");
            expect(waits).toEqual([cause]);
            expect(logged()).toEqual([]);
        },
    );

    const at = "2026-01-01T00:00:00.000Z";
    const outsideFile = { path: "runs/other/summary.md", version: "1", size: 1, modifiedAt: at, fileKey: null };
    const failed =
        (type: FsError["type"], reason: string): HostFiles["list"] =>
        () =>
            errAsync({ type, op: "storage.list", cause: new Error(reason) });
    it.each<[string, HostFiles["list"], FsError["type"], string]>([
        [
            "a page names a path outside its folder",
            () => okAsync({ kind: "ok", files: [outsideFile], folders: [], nextCursor: null }),
            "read_failed",
            "a page names a path that is not below its folder",
        ],
        ["a disk fails", failed("read_failed", "EIO"), "read_failed", "EIO"],
        ["the access is denied", failed("permission_denied", "EACCES"), "permission_denied", "EACCES"],
        ["the storage refuses the request", failed("fetch_failed", "the storage answered 403"), "fetch_failed", "the storage answered 403"],
    ])("fails the read of a summary with its reason in the log, and does not wait, when %s", async (_name, answer, type, reason) => {
        const { seed, waits, logged } = seedOverStorage(answer);

        await expect(seed).rejects.toMatchObject({ value: { type } });
        expect(waits).toEqual([]);
        expect(logged()).toEqual([reason]);
    });

    it("includes the data orientation when a profile is persisted", async () => {
        const root = await makeWorkspace();
        const { prompt } = await composeStepSeed({
            input: input([planStep("T1S1")]),
            stepId: "T1S1",
            runId: RUN_ID,
            deps: deps(root, { profile: PROFILE }),
        });

        expect(prompt).toContain("Data orientation");
        expect(prompt).toContain("transcriptomics");
        expect(prompt).toContain("Homo sapiens");
        expect(prompt).toContain(`/project/${SOURCE_ID}/counts.csv`);
    });

    it("omits the orientation section when the analysis has not been profiled", async () => {
        const root = await makeWorkspace();
        const { prompt } = await composeStepSeed({
            input: input([planStep("T1S1")]),
            stepId: "T1S1",
            runId: RUN_ID,
            deps: deps(root),
        });

        expect(prompt).not.toContain("Data orientation");
        expect(prompt).toContain("QUESTION_T1S1");
    });

    it("carries the goal and each constraint with its origin, and leaves out the hypotheses and the findings", async () => {
        const root = await makeWorkspace();
        const { prompt: seed } = await composeStepSeed({
            input: input([planStep("T1S1")]),
            stepId: "T1S1",
            runId: RUN_ID,
            deps: deps(root, { memory: { current: memoryEntries() } }),
        });

        expect(seed).toContain("## Analysis memory (read only)");
        expect(seed).toContain("Goal: MEMORY_GOAL");
        expect(seed).toContain("- (user) USER_RULE");
        expect(seed).toContain("- (agent) AGENT_RULE");
        expect(seed).not.toContain("HYPOTHESIS_TEXT");
        expect(seed).not.toContain("FINDING_TEXT");
    });

    it("omits the memory section when the analysis has no working-memory row", async () => {
        const root = await makeWorkspace();
        const { prompt: seed } = await composeStepSeed({ input: input([planStep("T1S1")]), stepId: "T1S1", runId: RUN_ID, deps: deps(root) });

        expect(seed).not.toContain("Analysis memory");
        expect(seed).toContain("QUESTION_T1S1");
    });

    it("reads the memory at each dispatch, thus a later step sees an edit made during the run", async () => {
        const root = await makeWorkspace();
        const memory = { current: memoryEntries() };
        const stepDeps = deps(root, { memory });
        const runInput = input([planStep("T1S1"), planStep("T1S2")]);

        const { prompt: first } = await composeStepSeed({ input: runInput, stepId: "T1S1", runId: RUN_ID, deps: stepDeps });
        memory.current = memoryEntries({
            constraints: [memoryEntry({ id: "c3", seq: 6, type: "constraint", text: "EDITED_RULE", author: { kind: "person", id: "user-1" } })],
        });
        const { prompt: second } = await composeStepSeed({ input: runInput, stepId: "T1S2", runId: RUN_ID, deps: stepDeps });

        expect(first).toContain("USER_RULE");
        expect(first).not.toContain("EDITED_RULE");
        expect(second).toContain("EDITED_RULE");
        expect(second).not.toContain("USER_RULE");
    });

    it("leaves the memory section out when the working-memory read fails", async () => {
        const root = await makeWorkspace();
        const { prompt: seed } = await composeStepSeed({
            input: input([planStep("T1S1")]),
            stepId: "T1S1",
            runId: RUN_ID,
            deps: deps(root, { memoryReadFails: true }),
        });
        expect(seed).not.toContain(ANALYSIS_MEMORY_HEADING);
        expect(seed.length).toBeGreaterThan(0);
    });

    it("recomposes byte-identically from the same durable inputs (replay stability)", async () => {
        const root = await makeWorkspace();
        await writeStepSummary(root, "T1S1", "# DE results\n\n412 genes.");
        const args = {
            input: input([planStep("T1S1"), planStep("T1S2", ["T1S1"])]),
            stepId: "T1S2",
            runId: RUN_ID,
            deps: deps(root, {
                profile: PROFILE,
                artifactsByStep: { T1S1: [{ path: "runs/run-1/T1S1/output/de.csv", artifact_type: "output" }] },
                memory: { current: memoryEntries() },
            }),
        };

        expect((await composeStepSeed(args)).prompt).toBe((await composeStepSeed(args)).prompt);
    });

    it("bounds a pathological dependency summary to the excerpt budget", async () => {
        const root = await makeWorkspace();
        await writeStepSummary(root, "T1S1", "M".repeat(200_000));

        const { prompt } = await composeStepSeed({
            input: input([planStep("T1S1"), planStep("T1S2", ["T1S1"])]),
            stepId: "T1S2",
            runId: RUN_ID,
            deps: deps(root),
        });

        // A 200k-char summary must not become a 200k-char prompt: the seed carries
        // the gist and the PATH to the rest.
        expect(prompt.length).toBeLessThan(3_000);
        expect(prompt).toContain(`/${ANALYSIS_ID}/runs/${RUN_ID}/T1S1/summary.md`);
    });

    it("throws when the dispatched step carries no plan data", async () => {
        const root = await makeWorkspace();
        const bad: ExecuteAnalysisInput = { ...input([planStep("T1S1")]), planStepById: {} };

        await expect(composeStepSeed({ input: bad, stepId: "T1S1", runId: RUN_ID, deps: deps(root) })).rejects.toThrow("missing from planStepById");
    });
});

// ── The template contract and the binding ────────────────────────────

describe("composeStepSeed template contract", () => {
    const adaptableSlots = contractAnswer()
        .parameters.filter((slot) => slot.adaptable)
        .map((slot) => slot.name);

    it("renders the contract of a grounded step and binds the plan settings to its adaptable slots", async () => {
        const root = await makeWorkspace();
        const fake = fakeKnowledgeClient();

        const seed = await composeStepSeed({
            input: input([planStep("T1S2", [], grounded(SETTINGS))]),
            stepId: "T1S2",
            runId: RUN_ID,
            deps: deps(root, {}, fake.client),
        });

        // The contract was read for the reference of the plan, once.
        expect(fake.calls.contract).toEqual([{ template: TEMPLATE_REF }]);
        // Every adaptable slot with its permitted values, and not the pinned alpha.
        expect(seed.prompt).toContain("## Template contract");
        for (const name of adaptableSlots) expect(seed.prompt).toContain(`- \`${name}\` (`);
        expect(seed.prompt).toContain('"apeglm", "ashr", "none"');
        expect(seed.prompt).not.toContain("- `alpha` (");
        expect(seed.prompt).not.toContain("not retrieved");
        // The inputs of the template.
        expect(seed.prompt).toContain("`{{counts_path}}`");
        // The setting that names an adaptable slot is bound, with its source.
        expect(seed.prompt).toContain('`lfc_shrink` = "apeglm" (doi:10.1093/bioinformatics/bty895)');
        // The script reads the pinned slot at the plan value, thus the setting needs no act of the agent.
        expect(seed.prompt).toContain(
            "Done by the script (the plan states them, and the script does them with no slot or with a pinned slot; send no value for them):\n" +
                "- `alpha` = 0.05 (differential_expression; doi:10.1186/s13059-014-0550-8): pinned by the template at the same value",
        );
        // The name that no slot carries is unbound with the reason, and the pinned setting is not in that list.
        expect(seed.prompt).toContain(
            'Unbound settings (the plan states them, and no bound slot carries them):\n- `inference` = "none" (enrichment): no slot of the template carries it',
        );
        expect(seed.template?.binding).toEqual({
            ...BINDING_BASE,
            slots: { lfc_shrink: "apeglm" },
            sources: { lfc_shrink: "doi:10.1093/bioinformatics/bty895" },
        });
        // The local slots are marked in the section, thus the agent knows which values never leave the machine.
        expect(seed.prompt).toContain("- `counts_path` (string; local; required)");
    });

    it("carries the notes of the served contract into the Template contract section", async () => {
        const root = await makeWorkspace();
        const fake = fakeKnowledgeClient({
            contract: { ...contractAnswer(), notes: "  The condition column is renamed to `condition` inside the script.  " },
        });

        const seed = await composeStepSeed({
            input: input([planStep("T1S2", [], grounded(SETTINGS))]),
            stepId: "T1S2",
            runId: RUN_ID,
            deps: deps(root, {}, fake.client),
        });

        expect(seed.prompt).toContain(
            "Notes of the template (the input requirements of the script):\nThe condition column is renamed to `condition` inside the script.\n",
        );
    });

    it("reports a plan value that differs from a pinned slot as a conflict, and binds it nowhere", async () => {
        const root = await makeWorkspace();
        const fake = fakeKnowledgeClient();

        const seed = await composeStepSeed({
            input: input([planStep("T1S2", [], grounded([{ step: "differential_expression", name: "alpha", value: 0.01 }]))]),
            stepId: "T1S2",
            runId: RUN_ID,
            deps: deps(root, {}, fake.client),
        });

        expect(seed.prompt).toContain("`alpha` = 0.01 (differential_expression): the template pins `alpha` at 0.05, and the plan value cannot be sent");
        expect(seed.prompt).not.toContain("Bound by the plan");
        expect(seed.template?.binding).toEqual({ ...BINDING_BASE, slots: {}, sources: {} });
    });

    it("binds the first value when two procedure steps set the same slot, and reports a later different value", async () => {
        const root = await makeWorkspace();
        const fake = fakeKnowledgeClient();

        const seed = await composeStepSeed({
            input: input([
                planStep(
                    "T1S2",
                    [],
                    grounded([
                        { step: "differential_expression", name: "min_count", value: 10 },
                        { step: "normalize", name: "min_count", value: 10 },
                        { step: "filter", name: "min_count", value: 5 },
                    ]),
                ),
            ]),
            stepId: "T1S2",
            runId: RUN_ID,
            deps: deps(root, {}, fake.client),
        });

        expect(seed.template?.binding?.slots).toEqual({ min_count: 10 });
        expect(seed.prompt).toContain("`min_count` = 5 (filter): differs from the bound value 10 of the same slot");
        expect(seed.prompt).not.toContain("`min_count` = 10 (normalize)");
    });

    it("binds a number to a number slot, and leaves a policy word of the plan unbound with the reason", async () => {
        const root = await makeWorkspace();
        const fake = fakeKnowledgeClient();

        const seed = await composeStepSeed({
            input: input([
                planStep(
                    "T1S2",
                    [],
                    grounded([
                        { step: "filter_low_counts", name: "min_samples", value: "smallest_group_size" },
                        { step: "filter_low_counts", name: "min_count", value: 10, source: "doi:10.12688/f1000research.7035.1" },
                    ]),
                ),
            ]),
            stepId: "T1S2",
            runId: RUN_ID,
            deps: deps(root, {}, fake.client),
        });

        // The integer binds; the policy word stays with the agent, which states the integer it gives.
        expect(seed.prompt).toContain("`min_count` = 10 (doi:10.12688/f1000research.7035.1)");
        expect(seed.prompt).toContain(
            '`min_samples` = "smallest_group_size" (filter_low_counts): a policy of the plan, not a value of the `min_samples` slot (integer)',
        );
        expect(seed.template?.binding).toEqual({
            ...BINDING_BASE,
            slots: { min_count: 10 },
            sources: { min_count: "doi:10.12688/f1000research.7035.1" },
        });
    });

    it("binds the value of a departure in place of the value of the rule, and names the departure as its source", async () => {
        const root = await makeWorkspace();
        const fake = fakeKnowledgeClient();
        const departure = { rule: "R-0001@e7d0", setting: "min_count", value: 5, reason: "the panel holds 364 targets" };

        const seed = await composeStepSeed({
            input: input([
                planStep(
                    "T1S2",
                    [],
                    departed(grounded([{ step: "filter_low_counts", name: "min_count", value: 10, source: "doi:10.12688/f1000research.7035.1" }]), [departure]),
                ),
            ]),
            stepId: "T1S2",
            runId: RUN_ID,
            deps: deps(root, {}, fake.client),
        });

        expect(seed.template?.binding).toEqual({
            ...BINDING_BASE,
            slots: { min_count: 5 },
            sources: { min_count: "departure from R-0001@e7d0" },
            departures: [departure],
        });
        expect(seed.prompt).toContain("`min_count` = 5 (departure from R-0001@e7d0)");
        expect(seed.prompt).toContain("  - R-0001@e7d0: `min_count` = 5. the panel holds 364 targets");
        expect(seed.prompt).not.toContain("`min_count` = 10");
    });

    describe("a setting that the script of the template does with no slot", () => {
        const ADJUSTMENT = { step: "multiple_testing", name: "adjustment", value: "BH", source: "rule:R-0003" } as const;
        const doneContract = (entries: { setting: string; value: string | number | boolean }[] = [{ setting: "adjustment", value: "BH" }]) => ({
            ...contractAnswer(),
            settings_by_construction: entries,
        });
        const compose = async (grounding: AnalysisStep["grounding"], contract: ReturnType<typeof contractAnswer> = doneContract()) => {
            const root = await makeWorkspace();
            const fake = fakeKnowledgeClient({ contract });
            return composeStepSeed({ input: input([planStep("T1S2", [], grounding)]), stepId: "T1S2", runId: RUN_ID, deps: deps(root, {}, fake.client) });
        };
        const DONE = "Done by the script (the plan states them, and the script does them with no slot or with a pinned slot; send no value for them):";
        const LINE = '`adjustment` = "BH" (multiple_testing; rule:R-0003)';

        it("lists the setting as done by the script, binds no slot, and does not list it as unbound", async () => {
            const seed = await compose(grounded([ADJUSTMENT]));
            // The script reads only its own slots, thus the binding holds no slot and no source.
            expect(seed.template?.binding).toEqual({ ...BINDING_BASE, slots: {}, sources: {} });
            expect(seed.prompt).toContain(`${DONE}\n- ${LINE}`);
            expect(seed.prompt).not.toContain("no slot of the template carries it");
            expect(seed.prompt).not.toContain("Unbound settings");
        });

        it("lists the setting as unbound with no entry of the contract", async () => {
            const seed = await compose(grounded([ADJUSTMENT]), contractAnswer());
            expect(seed.prompt).toContain(`${LINE}: no slot of the template carries it`);
            expect(seed.prompt).not.toContain("Done by the script");
        });

        it("reports a different plan value as a conflict: no slot can send it", async () => {
            const changed = { rule: "R-0003@bb22", setting: "adjustment", value: "bonferroni", reason: "the plan controls the family-wise error rate" };
            const seed = await compose(departed(grounded([ADJUSTMENT]), [changed]));
            expect(seed.template?.binding).toEqual({ ...BINDING_BASE, slots: {}, sources: {}, departures: [changed] });
            expect(seed.prompt).toContain('the script of the template does `adjustment` = "BH" with no slot, and the plan value cannot be sent');
            expect(seed.prompt).not.toContain("Done by the script");
        });

        it("reports a setting that the plan removes: the script does it with no slot, and the binding excludes no slot", async () => {
            const removed = { rule: "R-0003@bb22", setting: "adjustment", reason: "the plan reports the raw p-values" };
            const seed = await compose(departed(grounded([ADJUSTMENT]), [removed]));
            expect(seed.template?.binding).toEqual({ ...BINDING_BASE, slots: {}, sources: {}, departures: [removed] });
            expect(seed.prompt).toContain(
                'the plan departs from R-0003@bb22 and does not apply it (the plan reports the raw p-values), but the script of the template does `adjustment` = "BH" with no slot',
            );
            expect(seed.prompt).not.toContain("Done by the script");
        });

        it("matches a boolean of the contract against the value of the plan", async () => {
            const filtering = { step: "multiple_testing", name: "independent_filtering", value: true };
            const seed = await compose(grounded([filtering]), doneContract([{ setting: "independent_filtering", value: true }]));
            expect(seed.prompt).toContain(`${DONE}\n- \`independent_filtering\` = true (multiple_testing)`);
        });

        it("lets a slot of the same name carry the setting: the entry of the contract then says nothing", async () => {
            const direct = { step: "filter_low_counts", name: "min_count", value: 10, source: "doi:10.12688/f1000research.7035.1" };
            const seed = await compose(grounded([direct]), doneContract([{ setting: "min_count", value: 10 }]));
            expect(seed.template?.binding).toEqual({ ...BINDING_BASE, slots: { min_count: 10 }, sources: { min_count: "doi:10.12688/f1000research.7035.1" } });
            expect(seed.prompt).not.toContain("Done by the script");
        });

        it("says nothing as done when the served version differs from the plan", async () => {
            const seed = await compose(grounded([ADJUSTMENT]), { ...doneContract(), version: "9.9.9" });
            expect(seed.template?.binding).toBeUndefined();
            expect(seed.prompt).toContain("not bound, because the served version differs from the plan");
            expect(seed.prompt).not.toContain("Done by the script");
        });
    });

    describe("a policy setting that the template maps to a slot", () => {
        const POLICY = { step: "filter_low_counts", name: "depth_policy", value: "low_depth_panel", source: "rule:R-0571" } as const;
        const mappedContract = (slot = "min_count", slotValue: string | number = 5) => ({
            ...contractAnswer(),
            setting_bindings: [{ setting: "depth_policy", value: "low_depth_panel", slot, slot_value: slotValue }],
        });
        const compose = async (grounding: AnalysisStep["grounding"], contract: ReturnType<typeof contractAnswer> = mappedContract()) => {
            const root = await makeWorkspace();
            const fake = fakeKnowledgeClient({ contract });
            return composeStepSeed({ input: input([planStep("T1S2", [], grounding)]), stepId: "T1S2", runId: RUN_ID, deps: deps(root, {}, fake.client) });
        };

        it("binds the slot value of the map, and names the setting and its source", async () => {
            const seed = await compose(grounded([POLICY]));
            expect(seed.template?.binding).toEqual({
                ...BINDING_BASE,
                slots: { min_count: 5 },
                sources: { min_count: "the plan setting `depth_policy`; rule:R-0571" },
            });
            expect(seed.prompt).toContain("`min_count` = 5 (the plan setting `depth_policy`; rule:R-0571)");
            expect(seed.prompt).not.toContain("no slot of the template carries it");
        });

        it("matches a list setting, whose members the skeleton keeps as text, against the typed list of the map", async () => {
            const listed = { step: "filter_low_counts", name: "depth_bounds", value: ["1", "2"] };
            const contract = { ...contractAnswer(), setting_bindings: [{ setting: "depth_bounds", value: [1, 2], slot: "min_count", slot_value: 5 }] };
            const seed = await compose(grounded([listed]), contract);
            expect(seed.template?.binding).toEqual({ ...BINDING_BASE, slots: { min_count: 5 }, sources: { min_count: "the plan setting `depth_bounds`" } });
        });

        it("binds nothing with no map: the policy stays a plan setting", async () => {
            const seed = await compose(grounded([POLICY]), contractAnswer());
            expect(seed.template?.binding).toEqual({ ...BINDING_BASE, slots: {}, sources: {} });
            expect(seed.prompt).toContain('`depth_policy` = "low_depth_panel" (filter_low_counts; rule:R-0571): no slot of the template carries it');
        });

        it("reads the setting after its departure: a different word binds nothing, and a removed word binds nothing and excludes no slot", async () => {
            const changed = { rule: "R-0571@aa11", setting: "depth_policy", value: "full_depth", reason: "the panel has the depth of a full library" };
            const withValue = await compose(departed(grounded([POLICY]), [changed]));
            expect(withValue.template?.binding).toEqual({ ...BINDING_BASE, slots: {}, sources: {}, departures: [changed] });
            expect(withValue.prompt).toContain("no slot of the template carries it");

            const removed = { rule: "R-0571@aa11", setting: "depth_policy", reason: "the plan keeps the default filter" };
            const withoutValue = await compose(departed(grounded([POLICY]), [removed]));
            expect(withoutValue.template?.binding).toEqual({ ...BINDING_BASE, slots: {}, sources: {}, departures: [removed] });
            expect(withoutValue.prompt).toContain("the plan departs from R-0571@aa11 and does not apply it");
        });

        it("keeps the first value of a slot that a setting by name and a mapped setting both give", async () => {
            const direct = { step: "filter_low_counts", name: "min_count", value: 10, source: "doi:10.12688/f1000research.7035.1" };
            const seed = await compose(grounded([direct, POLICY]));
            expect(seed.template?.binding).toEqual({ ...BINDING_BASE, slots: { min_count: 10 }, sources: { min_count: "doi:10.12688/f1000research.7035.1" } });
            expect(seed.prompt).toContain(
                '`depth_policy` = "low_depth_panel" (filter_low_counts; rule:R-0571): differs from the bound value 10 of the same slot',
            );
        });

        it("binds nothing when the served contract does not take the mapped value", async () => {
            for (const contract of [mappedContract("absent_slot"), mappedContract("counts_path", "x.csv"), mappedContract("min_count", "many")]) {
                const seed = await compose(grounded([POLICY]), contract);
                expect(seed.template?.binding).toEqual({ ...BINDING_BASE, slots: {}, sources: {} });
                expect(seed.prompt).toContain("which the served contract does not take");
            }
        });

        it("binds nothing when the served version differs from the plan", async () => {
            const seed = await compose(grounded([POLICY]), { ...mappedContract(), version: "9.9.9" });
            expect(seed.template?.binding).toBeUndefined();
            expect(seed.prompt).toContain("not bound, because the served version differs from the plan");
        });
    });

    it("binds no value for a slot that a departure does not apply, names it as excluded, and asks for the value of the plan", async () => {
        const root = await makeWorkspace();
        const fake = fakeKnowledgeClient();
        const departure = { rule: "R-0001@e7d0", setting: "lfc_shrink", reason: "the plan reports the unshrunk fold changes" };

        const seed = await composeStepSeed({
            input: input([planStep("T1S2", [], departed(grounded(SETTINGS), [departure]))]),
            stepId: "T1S2",
            runId: RUN_ID,
            deps: deps(root, {}, fake.client),
        });

        expect(seed.template?.binding).toEqual({ ...BINDING_BASE, slots: {}, sources: {}, departures: [departure], excluded: ["lfc_shrink"] });
        expect(seed.prompt).toContain(
            '`lfc_shrink` = "apeglm" (differential_expression; doi:10.1093/bioinformatics/bty895): the plan departs from R-0001@e7d0 and does not apply it (the plan reports the unshrunk fold changes), but the template gives each slot a value; send the value that matches the plan, with an `overrides` entry and the reason',
        );
        expect(seed.prompt).toContain("  - R-0001@e7d0: `lfc_shrink` not applied. the plan reports the unshrunk fold changes");
    });

    it("excludes no slot for a departure from a setting that no slot carries", async () => {
        const root = await makeWorkspace();
        const fake = fakeKnowledgeClient();
        const departure = { rule: "R-0001@e7d0", setting: "gc_bias", reason: "the inputs hold no amplicon sequence" };

        const seed = await composeStepSeed({
            input: input([planStep("T1S2", [], departed(grounded([{ step: "qc_bias", name: "gc_bias", value: true }]), [departure]))]),
            stepId: "T1S2",
            runId: RUN_ID,
            deps: deps(root, {}, fake.client),
        });

        expect(seed.template?.binding).toEqual({ ...BINDING_BASE, slots: {}, sources: {}, departures: [departure] });
        expect(seed.prompt).toContain(
            "`gc_bias` = true (qc_bias): the plan departs from R-0001@e7d0 and does not apply it (the inputs hold no amplicon sequence)\n",
        );
    });

    it("leaves a departure value that does not fit its slot unbound, with the departure in the line", async () => {
        const root = await makeWorkspace();
        const fake = fakeKnowledgeClient();
        const departure = { rule: "R-0001@e7d0", setting: "min_count", value: "all_retained", reason: "the PCA uses each retained target" };

        const seed = await composeStepSeed({
            input: input([planStep("T1S2", [], departed(grounded([{ step: "filter_low_counts", name: "min_count", value: 10 }]), [departure]))]),
            stepId: "T1S2",
            runId: RUN_ID,
            deps: deps(root, {}, fake.client),
        });

        expect(seed.template?.binding?.slots).toEqual({});
        expect(seed.prompt).toContain(
            '`min_count` = "all_retained" (filter_low_counts; departure from R-0001@e7d0: the PCA uses each retained target): a policy of the plan, not a value of the `min_count` slot (integer)',
        );
    });

    it("gives a seed with no text of the knowledge service for a plan with no grounding and no client", async () => {
        const root = await makeWorkspace();

        const seed = await composeStepSeed({
            input: input([planStep("T1S1"), planStep("T1S2", ["T1S1"])]),
            stepId: "T1S2",
            runId: RUN_ID,
            deps: deps(root),
        });

        // The harness with no knowledge service: the seed names no tool that is not attached and no contract.
        expect(seed.template?.binding).toBeUndefined();
        expect(seed.prompt).not.toContain("knowledge_");
        expect(seed.prompt).not.toContain("Template contract");
        expect(seed.prompt).not.toContain("reported fit");
    });

    it("says the contract was not retrieved when no client is bound, and renders no section", async () => {
        const root = await makeWorkspace();

        const seed = await composeStepSeed({
            input: input([planStep("T1S2", [], grounded(SETTINGS))]),
            stepId: "T1S2",
            runId: RUN_ID,
            deps: deps(root),
        });

        expect(seed.prompt).toContain("- Template contract: not retrieved (no template source is bound)");
        expect(seed.prompt).not.toContain("## Template contract");
        expect(seed.template?.binding).toBeUndefined();
    });

    it("says the contract was not retrieved, with the reason, when the service does not answer", async () => {
        const root = await makeWorkspace();
        const fake = fakeKnowledgeClient({ contract: { match: "unavailable", reason: "connect ECONNREFUSED" } });

        const seed = await composeStepSeed({
            input: input([planStep("T1S2", [], grounded(SETTINGS))]),
            stepId: "T1S2",
            runId: RUN_ID,
            deps: deps(root, {}, fake.client),
        });

        expect(seed.prompt).toContain("- Template contract: not retrieved (the template source did not answer: connect ECONNREFUSED)");
        expect(seed.prompt).not.toContain("## Template contract");
        expect(seed.template?.binding).toBeUndefined();
    });

    it("says the contract was not retrieved when the service does not hold the template", async () => {
        const root = await makeWorkspace();
        const fake = fakeKnowledgeClient({
            contract: { match: "rejected", message: "no such template", issues: [{ field: "template", message: "no such template" }] },
        });

        const seed = await composeStepSeed({
            input: input([planStep("T1S2", [], grounded(SETTINGS, "tpl-missing@1.0.0"))]),
            stepId: "T1S2",
            runId: RUN_ID,
            deps: deps(root, {}, fake.client),
        });

        expect(seed.prompt).toContain("- Template contract: not retrieved (the template lookup was refused: no such template)");
        expect(seed.template?.binding).toBeUndefined();
    });

    it("renders a served version that differs from the plan as a caveat, lists the settings as unbound, and binds nothing", async () => {
        const root = await makeWorkspace();
        const fake = fakeKnowledgeClient({ contract: { ...contractAnswer(), version: "1.1.0" } });

        const seed = await composeStepSeed({
            input: input([planStep("T1S2", [], grounded(SETTINGS))]),
            stepId: "T1S2",
            runId: RUN_ID,
            deps: deps(root, {}, fake.client),
        });

        expect(seed.prompt).toContain("## Template contract");
        expect(seed.prompt).toContain("the plan names version 1.0.0, and the service serves version 1.1.0");
        expect(seed.prompt).toContain(
            '`lfc_shrink` = "apeglm" (differential_expression; doi:10.1093/bioinformatics/bty895): not bound, because the served version differs from the plan',
        );
        expect(seed.prompt).not.toContain("Bound by the plan");
        expect(seed.template?.binding).toBeUndefined();
    });

    it("fetches no contract for a step whose grounding names no template", async () => {
        const root = await makeWorkspace();
        const fake = fakeKnowledgeClient();

        const seed = await composeStepSeed({
            input: input([planStep("T1S2", [], grounded(SETTINGS, null))]),
            stepId: "T1S2",
            runId: RUN_ID,
            deps: deps(root, {}, fake.client),
        });

        expect(fake.calls.contract).toEqual([]);
        expect(seed.prompt).not.toContain("Template contract");
        expect(seed.template?.binding).toBeUndefined();
    });

    it("fetches no contract for an open step that names a template, and renders no template", async () => {
        const root = await makeWorkspace();
        const fake = fakeKnowledgeClient();
        const open: AnalysisStep = { ...planStep("T1S2", [], grounded(SETTINGS)), kind: "open" };

        const seed = await composeStepSeed({ input: input([open]), stepId: "T1S2", runId: RUN_ID, deps: deps(root, {}, fake.client) });

        expect(fake.calls.contract).toEqual([]);
        expect(seed.prompt).not.toContain("Template");
        expect(seed.template).toBeUndefined();
    });

    it("gives a template step its template, with the binding of the served contract", async () => {
        const root = await makeWorkspace();
        const fake = fakeKnowledgeClient();

        const seed = await composeStepSeed({
            input: input([planStep("T1S2", [], grounded(SETTINGS))]),
            stepId: "T1S2",
            runId: RUN_ID,
            deps: deps(root, {}, fake.client),
        });

        expect(seed.template?.ref).toBe(TEMPLATE_REF);
        expect(seed.template?.binding?.template).toBe(TEMPLATE_REF);
    });

    it("recomposes byte-identically with the contract in the seed (replay stability)", async () => {
        const root = await makeWorkspace();
        await writeStepSummary(root, "T1S1", "# QC\n\nSix samples pass.");
        const args = {
            input: input([planStep("T1S1"), planStep("T1S2", ["T1S1"], grounded(SETTINGS))]),
            stepId: "T1S2",
            runId: RUN_ID,
            deps: deps(root, { profile: PROFILE }, fakeKnowledgeClient().client),
        };

        const first = await composeStepSeed(args);
        const second = await composeStepSeed(args);
        expect(first.prompt).toBe(second.prompt);
        expect(first.template?.binding).toEqual(second.template?.binding);
    });
});

describe("composeStepSeed with the custom templates of the analysis", () => {
    function myDe(notes: string) {
        const built = buildCustomTemplateVersion({
            expectedId: "my-de",
            version: 1,
            templateMarkdown: ["---", "name: my-de", "description: Custom DE", "parameters:", "  - name: counts_path", "---", "", notes].join("\n"),
            files: { "main.py": "COUNTS = {{counts_path}}\n" },
        });
        if (!built.ok) throw new Error(JSON.stringify(built.gaps));
        return built.template;
    }

    it("reads custom/<id>@<n> in the catalog of the analysis of the run, thus two analyses with one id stay apart", async () => {
        const root = await makeWorkspace();
        const owners: CatalogOwner[] = [];
        const catalogs: AgentCatalogs = {
            for: (owner) => {
                owners.push(owner);
                return createInMemoryCatalog({
                    templates: createInMemoryTemplateCatalog([
                        myDe(owner.kind === "analysis" && owner.analysisId === ANALYSIS_ID ? "Notes of analysis one." : "Notes of analysis two."),
                    ]),
                });
            },
        };
        const step: AnalysisStep = { ...planStep("T1S2"), kind: "template", template: "custom/my-de@1" };

        const seed = await composeStepSeed({ input: input([step]), stepId: "T1S2", runId: RUN_ID, deps: { ...deps(root), catalogs } });

        expect(seed.prompt).toContain("Notes of analysis one.");
        expect(seed.prompt).not.toContain("Notes of analysis two.");
        expect(owners).toEqual([{ kind: "analysis", analysisId: ANALYSIS_ID, runId: RUN_ID }]);
    });

    it("waits for a catalog that does not answer, and then reads the template", async () => {
        const root = await makeWorkspace();
        const failures = [new HostOutage("the catalog service restarts")];
        const waits: unknown[] = [];
        const catalogs: AgentCatalogs = {
            for: () => {
                const failure = failures.shift();
                if (failure !== undefined) throw failure;
                return createInMemoryCatalog({ templates: createInMemoryTemplateCatalog([myDe("Notes of the template.")]) });
            },
        };
        const step: AnalysisStep = { ...planStep("T1S2"), kind: "template", template: "custom/my-de@1" };

        const seed = await composeStepSeed({
            input: input([step]),
            stepId: "T1S2",
            runId: RUN_ID,
            deps: { ...deps(root), catalogs },
            pause: {
                inPlace,
                waitOut: (failure) => {
                    waits.push(failure);
                    return Promise.resolve(true);
                },
            },
        });

        expect(seed.prompt).toContain("Notes of the template.");
        expect(waits).toEqual([expect.any(HostOutage)]);
    });
});

describe("the seed of a step of a project with profiled sources", () => {
    let db: Pool;
    let dropDb: () => Promise<void>;

    beforeAll(async () => {
        const rig = await setupDbosForTests("step-seed-sources");
        db = rig.pool;
        dropDb = () => rig.drop();
    });

    afterAll(async () => {
        await dropDb();
    });

    /** The deps of the seed over the database of the suite, with a port that gives `view`. */
    function dbDeps(root: string, view: ProjectView): ExecuteAnalysisDeps {
        return { ...deps(root), pool: db, memory: createPostgresMemory({ pool: db }), resolveProjectView: () => Promise.resolve(view) };
    }

    /** The `## Data orientation` section of a seed, up to the next section. */
    function orientationOf(prompt: string): string {
        const start = prompt.indexOf("## Data orientation");
        if (start === -1) throw new Error("the seed has no data orientation");
        const next = prompt.indexOf("\n## ", start + 1);
        return next === -1 ? prompt.slice(start) : prompt.slice(start, next);
    }

    it("keeps the projections within the one bound, and names each other source by its id and its file count", async () => {
        const ids = Array.from({ length: MAX_PROJECTED_INDEX_ROOTS + 3 }, (_, index) => `seed-s${index}`);
        for (const [index, id] of ids.entries()) await completeProfileOfSource(db, id, sourceProfileResult(id, 100 + index));
        const view = viewOfSources(ids.map((indexRootId) => ({ indexRootId, name: `Name of ${indexRootId}` })));

        const { prompt } = await composeStepSeed({
            input: input([planStep("T1S1")]),
            stepId: "T1S1",
            runId: RUN_ID,
            deps: dbDeps(await makeWorkspace(), view),
        });

        const orientation = orientationOf(prompt);
        expect(orientation.length).toBeLessThanOrEqual(DATA_PROFILE_ORIENTATION_MAX_CHARS + 200);
        for (const [index, id] of ids.entries()) {
            if (index < MAX_PROJECTED_INDEX_ROOTS) expect(orientation).toContain(`Index root /project/${id} "Name of ${id}"`);
            else {
                expect(orientation).toContain(`- ${id}: ${100 + index} files`);
                expect(orientation).not.toContain(`Index root /project/${id}`);
            }
        }
        expect(orientation.indexOf("Index root /project/seed-s0")).toBeLessThan(orientation.indexOf("Index root /project/seed-s1"));
    });

    it("gives no orientation while the first profile of each source of the view runs", async () => {
        await startSourceProfile(db, "seed-running");

        const { prompt } = await composeStepSeed({
            input: input([planStep("T1S1")]),
            stepId: "T1S1",
            runId: RUN_ID,
            deps: dbDeps(await makeWorkspace(), viewOfSources([{ indexRootId: "seed-running", name: "Running" }])),
        });

        expect(prompt).not.toContain("## Data orientation");
    });
});
