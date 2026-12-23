/**
 * The profile of a source inside its DBOS workflow (source-data-profile spec): the trigger, the body under a source
 * scope over the staged files of the source, the next attempt of a change during a profile, the empty source, the
 * removal of a set of sources, the refusals of the trigger, and a cause that needs a person.
 *
 * A test-registered workflow runs the body of a source profile, and a next attempt starts that same workflow.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { lstat, mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import { DBOS } from "@dbos-inc/dbos-sdk";
import { errAsync, okAsync, ResultAsync } from "neverthrow";
import type { Pool } from "pg";

import { countingQuerier } from "../../__tests__/setup/counting-querier.js";
import { setupDbosForTests, type DbosTestRig } from "../../__tests__/setup/dbos.js";
import { silentLogger } from "../../__tests__/setup/logger.js";
import { makeFakeSandboxClient } from "../../agents/sandbox/__fixtures__/deps.js";
import { makeLocalAuth } from "../../auth/local-auth-context.js";
import type { AgentSession } from "../../auth/types.js";
import { createInMemoryCatalog, testCatalogServices } from "../../catalog/memory.js";
import { createDbosRunLauncher } from "../../execution/dbos-run-launcher.js";
import type { RunAuthorizer } from "../../execution/run-authorizer.js";
import { buildSetMenu } from "../../input-scan/menu.js";
import { detectSets } from "../../input-scan/detect-sets.js";
import { scanInputTree } from "../../input-scan/scan.js";
import { presentAt, presentFind } from "../../lib/present.js";
import type { ChatProvider, EmbeddingProvider } from "../../providers/types.js";
import { fakeLeases, leaseOverClient, type FakeLeases } from "../../sandbox/__fixtures__/leases.js";
import type { Querier } from "../../state/db.js";
import { replaceProfileNotes, upsertNotes, type NoteWrite } from "../../state/file-notes.js";
import { recordStoredFiles, upsertStepItems } from "../../state/items.js";
import {
    claimIndexRootProfile,
    completeIndexRootProfile,
    deleteIndexRootProfiles,
    readIndexRootProfiles,
    type IndexRootProfile,
} from "../../state/index-root-profiles.js";
import { callTools, reply, scriptedModel, text, toolCall, type ScriptStep } from "../../testing.js";
import { diskVersionOf } from "../../workspace/confined-open.js";
import { createWorkspaceFilesystem, type WorkspaceFilesystem } from "../../workspace/filesystem.js";
import type { HostFiles } from "../../workspace/host-files.js";
import type { ProjectView, ResolveProjectView } from "../../workspace/project-view.js";
import {
    removeIndexRootProfiles,
    runIndexRootProfileBody,
    INDEX_ROOT_PROFILE_REMOVAL_MAX_IDS,
    triggerIndexRootProfile,
    type IndexRootProfileDeps,
    type IndexRootProfileTriggerDeps,
    type IndexRootProfileWorkflowInput,
} from "../index-root-profile.js";
import { diskReads, memoryHost } from "../../workspace/__fixtures__/read-access.js";

if (DBOS.isInitialized()) {
    await DBOS.shutdown();
}

/** The model and the sandbox module of one source: each test profiles its own source. */
type Case = { readonly provider: ChatProvider; readonly leases: FakeLeases; readonly workspaceFs?: WorkspaceFilesystem };
const cases = new Map<string, Case>();
let shared: Omit<IndexRootProfileDeps, "provider" | "leases"> | undefined;

/** The end of the body of the next attempt of a source. The code of a cancelled body runs on until its next DBOS operation. */
const bodyEnds = new Map<string, () => void>();

function bodyEnd(indexRootId: string): Promise<void> {
    return new Promise((resolve) => bodyEnds.set(indexRootId, resolve));
}

const sourceWorkflow: (input: IndexRootProfileWorkflowInput) => Promise<void> = DBOS.registerWorkflow(
    async (input: IndexRootProfileWorkflowInput): Promise<void> => {
        try {
            const current = cases.get(input.indexRootId);
            if (current === undefined || shared === undefined) throw new Error(`no case for ${input.indexRootId}`);
            await runIndexRootProfileBody(input, { ...shared, ...current, workspaceFs: current.workspaceFs ?? shared.workspaceFs, workflow: sourceWorkflow });
        } finally {
            bodyEnds.get(input.indexRootId)?.();
        }
    },
    { name: "source-profile-test" },
);

/** The gate of the next embedding request: it holds the replace of the notes after its start and before its page. */
let embeddingGate: { readonly enter: () => void; readonly opened: Promise<void> } | undefined;

const embedding: EmbeddingProvider = {
    dimensions: 3,
    embed: (texts) => {
        const held = embeddingGate;
        embeddingGate = undefined;
        const vectors = texts.map(() => [1, 0, 0]);
        if (held === undefined) return okAsync(vectors);
        held.enter();
        return ResultAsync.fromSafePromise(held.opened.then(() => vectors));
    },
};

/** Hold the next embedding request until the test opens it. */
function holdNextEmbedding(): { readonly entered: Promise<void>; readonly open: () => void } {
    let enter: () => void = () => undefined;
    let open: () => void = () => undefined;
    const entered = new Promise<void>((resolve) => {
        enter = resolve;
    });
    const opened = new Promise<void>((resolve) => {
        open = resolve;
    });
    embeddingGate = { enter, opened };
    return { entered, open };
}

/** A new source with a row of its profile and one note. */
async function indexedSource(indexRootId: string, entry = "group/earlier"): Promise<void> {
    (await claimIndexRootProfile(pool, indexRootId, `${indexRootId}-attempt`))._unsafeUnwrap();
    (await replaceProfileNotes(pool, { kind: "index_root", indexRootId }, [[groupNote(entry)]]))._unsafeUnwrap();
    (await completeIndexRootProfile(pool, indexRootId, `${indexRootId}-attempt`, null))._unsafeUnwrap();
}

/** A querier over the pool that fails each statement that starts with `start`. */
function failingStatement(start: string): Querier {
    return {
        query: (...args) => {
            const [config] = args;
            const text = typeof config === "string" ? config : config.text;
            if (text.startsWith(start)) return Promise.reject(new Error(`the statement fails: ${start}`));
            return pool.query(...args);
        },
    };
}

const BACKGROUND_USER = "embedder-background";
const MACHINE = { sandboxId: "sb-test", host: "127.0.0.1", port: 8765, backend: "docker" as const };

let rig: DbosTestRig;
let pool: Pool;
let root: string;
let triggerDeps: IndexRootProfileTriggerDeps;

/** The sources that the embedder holds staged. The view of another source holds no source. */
const held = new Set<string>();
/** The sources that each project attaches. */
const projects = new Map<string, readonly string[]>();

function indexRootPath(indexRootId: string): string {
    return join(root, "sources", indexRootId);
}

const resolveProjectView: ResolveProjectView = (session) => {
    const indexRootIds =
        session.scope.kind === "index_root" ? [session.scope.indexRootId].filter((id) => held.has(id)) : (projects.get(session.scope.projectId) ?? []);
    const view: ProjectView = {
        project: { indexRoots: indexRootIds.map((indexRootId) => ({ indexRootId, name: indexRootId, root: { hostPath: indexRootPath(indexRootId) } })) },
        output: null,
        siblings: [],
    };
    return Promise.resolve(view);
};

/** The run authorizer of the background work of the embedder: the run session names that work, not a person. */
const runAuthorizer: RunAuthorizer = {
    authorize: ({ auth, scope, provenance, frame }) =>
        okAsync({ runSession: { identity: { user: BACKGROUND_USER, org: "org-1" }, scope, provenance, runFrame: frame, auth }, mandateId: null }),
    revoke: () => okAsync(undefined),
    revokeByMandateId: () => okAsync(undefined),
    suspend: () => okAsync(undefined),
    renew: () => okAsync(undefined),
};

beforeAll(async () => {
    rig = await setupDbosForTests("source_profile");
    pool = rig.pool;
    root = await mkdtemp(join(tmpdir(), "harness-source-profile-"));
    const resolveWorkspaceRoot = (id: string): Promise<string> => Promise.resolve(join(root, "analyses", id));
    shared = {
        logger: silentLogger,
        pool,
        workspaceFs: createWorkspaceFilesystem(diskReads({ resolveProjectView, resolveWorkspaceRoot })),
        resolveWorkspaceRoot,
        resolveProjectView,
        model: "test-model",
        runAuthorizer,
        services: testCatalogServices(createInMemoryCatalog()),
        embedding,
        runLauncher: createDbosRunLauncher({ pool }),
    };
    triggerDeps = {
        logger: silentLogger,
        pool,
        runAuthorizer,
        runLauncher: createDbosRunLauncher({ pool }),
        resolveProjectView,
        workflow: sourceWorkflow,
    };
    if (!DBOS.isInitialized()) await DBOS.launch();
});

afterAll(async () => {
    await rig.drop();
    await rm(root, { recursive: true, force: true });
});

/** A new source that the embedder holds, with its staged files on disk and their records. */
async function newSource(files: Record<string, string>): Promise<string> {
    const indexRootId = rig.nextWorkflowId("src-");
    held.add(indexRootId);
    await mkdir(join(indexRootPath(indexRootId), "files"), { recursive: true });
    await stage(indexRootId, files);
    return indexRootId;
}

/** Put files of a source on the disk of the host. */
async function stage(indexRootId: string, files: Record<string, string>): Promise<void> {
    for (const [path, content] of Object.entries(files)) {
        const target = join(indexRootPath(indexRootId), "files", path);
        await mkdir(dirname(target), { recursive: true });
        await writeFile(target, content);
    }
}

function fastq(sample: string): string {
    return `@${sample}.1\nACGT\n+\nIIII\n`;
}

/** The menu id of the set of the staged tree whose template holds `fragment`, as the body scans it. */
async function setIdOf(indexRootId: string, fragment: string): Promise<string> {
    const session: AgentSession = {
        identity: { user: BACKGROUND_USER, org: "org-1" },
        scope: { kind: "index_root", indexRootId },
        provenance: { agentId: "test", callPath: ["test"] },
        auth: makeLocalAuth(),
    };
    const fs = createWorkspaceFilesystem(diskReads({ resolveProjectView, resolveWorkspaceRoot: () => Promise.reject(new Error("no analysis")) }));
    const scan = await scanInputTree({ session, fs, root: `/project/${indexRootId}` });
    const menu = buildSetMenu(detectSets(scan.files));
    return presentFind(menu.sets, (set) => set.pathTemplate.includes(fragment), "the set of the fragment").id;
}

/** The accepted submission of a profiler that groups the set of the reads and describes the sample sheet. */
function submission(indexRootId: string, readsSetId: string): ScriptStep {
    return callTools(
        toolCall("s1", "submit_profile", {
            notes: [
                {
                    target: { kind: "group", name: "reads", members: [{ kind: "set", setId: readsSetId }] },
                    description: "Raw reads of one sample.",
                    kind: "reads",
                },
                { target: { kind: "file", path: `/project/${indexRootId}/meta/samples.csv` }, description: "The samples.", kind: "sample-sheet" },
            ],
            summary: "Raw reads of the samples.",
            varies: [{ name: "condition", seenIn: [{ kind: "column", path: `/project/${indexRootId}/meta/samples.csv`, column: "condition" }] }],
            organism: null,
        }),
    );
}

/** A gate that holds a call, for example the first model call of a profile, until the test opens it. */
function gate(): {
    readonly entered: Promise<void>;
    readonly open: () => void;
    readonly wait: () => Promise<void>;
    readonly step: (then: ScriptStep) => ScriptStep;
} {
    let enter: () => void = () => undefined;
    let release: () => void = () => undefined;
    const entered = new Promise<void>((resolve) => {
        enter = resolve;
    });
    const opened = new Promise<void>((resolve) => {
        release = resolve;
    });
    const wait = async (): Promise<void> => {
        enter();
        await opened;
    };
    return {
        entered,
        open: () => release(),
        wait,
        step: (then) => async (call) => {
            await wait();
            return typeof then === "function" ? then(call) : then;
        },
    };
}

function caseOf(indexRootId: string, script: readonly ScriptStep[]): { readonly calls: readonly unknown[]; readonly leases: FakeLeases } {
    const model = scriptedModel(script);
    const leases = fakeLeases(leaseOverClient(makeFakeSandboxClient(), MACHINE, { held: false }));
    cases.set(indexRootId, { provider: model.provider, leases });
    return { calls: model.calls, leases };
}

function presentCase(indexRootId: string): Case {
    const current = cases.get(indexRootId);
    if (current === undefined) throw new Error(`no case for ${indexRootId}`);
    return current;
}

async function rowOf(indexRootId: string): Promise<IndexRootProfile | undefined> {
    return (await readIndexRootProfiles(pool, [indexRootId]))._unsafeUnwrap()[0];
}

/** Trigger the profile of a source with no file to describe, and give its row once the profile ended. */
async function emptied(indexRootId: string): Promise<IndexRootProfile> {
    expect(await trigger(indexRootId)).toBe("started");
    const row = await rowOf(indexRootId);
    if (row === undefined || row.workflowId === null) throw new Error(`no profile of ${indexRootId}`);
    return settled(indexRootId, row.workflowId);
}

async function trigger(indexRootId: string): Promise<string> {
    const outcome = (await triggerIndexRootProfile(triggerDeps, { auth: makeLocalAuth(), indexRootId }))._unsafeUnwrap();
    return outcome;
}

/** The row of the source once the attempt `workflowId` ended. */
async function settled(indexRootId: string, workflowId: string): Promise<IndexRootProfile> {
    await DBOS.retrieveWorkflow(workflowId).getResult();
    const row = await rowOf(indexRootId);
    if (row === undefined) throw new Error(`no row of ${indexRootId}`);
    return row;
}

/** The row of the source once an attempt other than `after` completed or failed. */
async function nextSettled(indexRootId: string, after: string, timeoutMs = 20_000): Promise<IndexRootProfile> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
        const row = await rowOf(indexRootId);
        if (row !== undefined && row.workflowId !== null && row.workflowId !== after && row.status !== "running") return row;
        if (Date.now() > deadline) throw new Error(`timed out: the next attempt of ${indexRootId}`);
        await sleep(50);
    }
}

type NoteRow = { target: string; key: string; name: string | null };

/** The notes of a source, with the name of a group and of a dimension. */
async function notesOf(indexRootId: string): Promise<NoteRow[]> {
    const { rows } = await pool.query<NoteRow>(
        "SELECT target, key, name FROM cortex_file_notes WHERE owner_kind = 'index_root' AND owner_id = $1 ORDER BY key",
        [indexRootId],
    );
    return rows;
}

function groupNote(key: string): NoteWrite {
    return { note: { target: "group", key, name: key, pattern: "raw/{}", files: 1, note: null, header: null }, embedding: null };
}

async function runningWorkflowOf(indexRootId: string): Promise<string> {
    const row = await rowOf(indexRootId);
    if (row?.status !== "running" || row.workflowId === null) throw new Error(`no running profile of ${indexRootId}`);
    return row.workflowId;
}

const READS = { "raw/s1.fastq": fastq("s1"), "raw/s2.fastq": fastq("s2"), "meta/samples.csv": "sample,condition\ns1,a\ns2,b\n" };

describe("the profile of a drive that only the host files give", () => {
    it("holds the items of its files, with no record that an embedder staged", async () => {
        const indexRootId = rig.nextWorkflowId("src-managed-");
        held.add(indexRootId);
        const table = `/project/${indexRootId}/meta/samples.csv`;
        const run = caseOf(indexRootId, [
            callTools(
                toolCall("s1", "submit_profile", {
                    notes: [{ target: { kind: "file", path: table }, description: "The samples.", kind: "sample-sheet" }],
                    summary: "One sample sheet.",
                    varies: [],
                    organism: null,
                }),
            ),
            reply([text("done")]),
        ]);
        const { host } = memoryHost({ "meta/samples.csv": READS["meta/samples.csv"] });
        const workspaceFs = createWorkspaceFilesystem({ files: host, resolveProjectView });
        cases.set(indexRootId, { ...presentCase(indexRootId), workspaceFs });

        expect(await trigger(indexRootId)).toBe("started");
        const row = await settled(indexRootId, await runningWorkflowOf(indexRootId));

        expect(row.result?.items.map((item) => [item.id, item.note?.kind])).toEqual([[table, "sample-sheet"]]);
        expect(run.calls.length).toBeGreaterThan(0);
    }, 30_000);
});

describe("a listing that takes longer than a trigger can wait", () => {
    it("starts the profile before the listing gives its first page, and the body writes the items after it", async () => {
        const indexRootId = rig.nextWorkflowId("src-slow-");
        held.add(indexRootId);
        caseOf(indexRootId, []);
        const { host } = memoryHost({});
        const listing = gate();
        const files: HostFiles = {
            ...host,
            list: (...args) => ResultAsync.fromSafePromise(listing.wait()).andThen(() => host.list(...args)),
        };
        cases.set(indexRootId, { ...presentCase(indexRootId), workspaceFs: createWorkspaceFilesystem({ files, resolveProjectView }) });

        expect(await trigger(indexRootId)).toBe("started");
        const workflowId = await runningWorkflowOf(indexRootId);
        await listing.entered;
        expect(await trigger(indexRootId)).toBe("requested");
        expect((await rowOf(indexRootId))?.status).toBe("running");
        listing.open();

        await settled(indexRootId, workflowId);
        expect(await nextSettled(indexRootId, workflowId)).toMatchObject({ status: "completed", result: null, requested: false });
    }, 30_000);

    it("fails the profile when the host gives no listing, and changes no item", async () => {
        const indexRootId = await newSource(READS);
        caseOf(indexRootId, [submission(indexRootId, await setIdOf(indexRootId, "raw/")), reply([text("done")])]);
        expect(await trigger(indexRootId)).toBe("started");
        await settled(indexRootId, await runningWorkflowOf(indexRootId));
        const itemsOf = async (): Promise<unknown[]> =>
            (await pool.query<{ path: string; version: string }>("SELECT path, version FROM cortex_items WHERE owner_id = $1 ORDER BY path", [indexRootId]))
                .rows;
        const before = await itemsOf();
        const { host } = memoryHost({});
        const files: HostFiles = { ...host, list: () => errAsync({ type: "read_failed", op: "hostFiles.list", cause: new Error("the host is down") }) };
        cases.set(indexRootId, { ...presentCase(indexRootId), workspaceFs: createWorkspaceFilesystem({ files, resolveProjectView }) });

        expect(await trigger(indexRootId)).toBe("started");
        const row = await settled(indexRootId, await runningWorkflowOf(indexRootId));

        expect(row).toMatchObject({ status: "failed", error: "the files of the index root did not list" });
        expect(before).toHaveLength(3);
        expect(await itemsOf()).toEqual(before);
    }, 30_000);
});

describe("the profile of a source", () => {
    it("completes over the staged files of the source, with member paths under /project/{indexRootId}/ and a run session of the source scope", async () => {
        const indexRootId = await newSource(READS);
        caseOf(indexRootId, [submission(indexRootId, await setIdOf(indexRootId, "raw/")), reply([text("done")])]);

        expect(await trigger(indexRootId)).toBe("started");
        const workflowId = await runningWorkflowOf(indexRootId);
        const row = await settled(indexRootId, workflowId);

        expect(row).toMatchObject({ status: "completed", workflowId, requested: false, error: null });
        const items = row.result?.items ?? [];
        expect(items.map((item) => [item.id, item.facts.members, item.note?.kind])).toEqual([
            ["group/reads", 2, "reads"],
            [`/project/${indexRootId}/meta/samples.csv`, 1, "sample-sheet"],
        ]);
        for (const item of items) expect(item.facts.pattern.startsWith(`/project/${indexRootId}/`)).toBe(true);
        expect(row.result?.overview?.varies[0]?.seenIn[0]?.values).toEqual({ distinct: 2, sample: ["a", "b"], wholeFile: true });

        expect((await DBOS.getWorkflowStatus(workflowId))?.input?.[0]).toMatchObject({
            runSession: { scope: { kind: "index_root", indexRootId }, identity: { user: BACKGROUND_USER, org: "org-1" } },
        });
    }, 30_000);

    it("absorbs a new file of a known group with no profiler agent and no sandbox", async () => {
        const indexRootId = await newSource(READS);
        const run = caseOf(indexRootId, [submission(indexRootId, await setIdOf(indexRootId, "raw/")), reply([text("done")])]);
        expect(await trigger(indexRootId)).toBe("started");
        const first = await settled(indexRootId, await runningWorkflowOf(indexRootId));
        const callsOfFirst = run.calls.length;

        await stage(indexRootId, { "raw/s9.fastq": fastq("s9") });
        expect(await trigger(indexRootId)).toBe("started");
        const second = await settled(indexRootId, await runningWorkflowOf(indexRootId));

        expect(second.status).toBe("completed");
        expect(second.workflowId).not.toBe(first.workflowId);
        expect(presentFind(second.result?.items ?? [], (item) => item.id === "group/reads").facts.members).toBe(3);
        expect(second.result?.overview?.summary).toBe(first.result?.overview?.summary);
        expect(run.calls).toHaveLength(callsOfFirst);
        expect(run.leases.bindings).toHaveLength(1);
    }, 30_000);

    it("asks no model about the outputs of a known analysis, and completes a drive that holds only them as empty", async () => {
        const indexRootId = await newSource(READS);
        const run = caseOf(indexRootId, [submission(indexRootId, await setIdOf(indexRootId, "raw/")), reply([text("done")])]);
        expect(await trigger(indexRootId)).toBe("started");
        const first = await settled(indexRootId, await runningWorkflowOf(indexRootId));
        const callsOfFirst = run.calls.length;

        const analysisId = rig.nextWorkflowId("an-");
        const origin = { by: "step", runId: "r1", stepId: "de", stepTitle: "DE", role: "output", hash: "h", artifactType: "output", template: null } as const;
        const outputs = Array.from({ length: 40 }, (_, i) => `runs/r1/de/output/t${i}.csv`);
        const written = outputs.map((path) => ({ path, sizeBytes: 5, format: "csv", columns: ["g", "p"], kind: "file" as const, origin }));
        (await upsertStepItems(pool, { kind: "analysis", analysisId, projectId: "p1" }, written))._unsafeUnwrap();
        const stored = Object.fromEntries(outputs.map((path) => [`out/${analysisId}/${path}`, "g,p\n1"]));
        await stage(indexRootId, stored);
        const copies = await Promise.all(
            outputs.map(async (path) => {
                const version = diskVersionOf(await lstat(join(indexRootPath(indexRootId), "files", "out", analysisId, path), { bigint: true }));
                return { path, version, sizeBytes: 5 };
            }),
        );
        expect((await recordStoredFiles(pool, { analysisId, indexRootId, folder: `out/${analysisId}` }, copies))._unsafeUnwrap()).toBe(40);
        expect(await trigger(indexRootId)).toBe("started");
        const second = await settled(indexRootId, await runningWorkflowOf(indexRootId));

        expect(run.calls).toHaveLength(callsOfFirst);
        expect(second.status).toBe("completed");
        expect(second.result?.items.map((item) => item.id)).toEqual(first.result?.items.map((item) => item.id));
        expect(second.result?.partition.keptFiles).toBe(first.result?.partition.keptFiles);
        const { rows } = await pool.query("SELECT columns FROM cortex_items WHERE owner_id = $1 AND path LIKE 'out/%'", [indexRootId]);
        expect(rows).toEqual(outputs.map(() => ({ columns: ["g", "p"] })));

        const onlyOutputs = await newSource(stored);
        const none = caseOf(onlyOutputs, []);
        expect(await emptied(onlyOutputs)).toMatchObject({ status: "completed", result: null });
        expect(none.calls).toHaveLength(0);
        expect(none.leases.bindings).toHaveLength(0);
    }, 30_000);

    it("gives one more attempt to a trigger during a profile, and the attempt covers the new file", async () => {
        const indexRootId = await newSource(READS);
        const held = gate();
        caseOf(indexRootId, [held.step(submission(indexRootId, await setIdOf(indexRootId, "raw/"))), reply([text("done")])]);

        expect(await trigger(indexRootId)).toBe("started");
        const first = await runningWorkflowOf(indexRootId);
        await held.entered;
        await stage(indexRootId, { "raw/s3.fastq": fastq("s3") });
        expect(await trigger(indexRootId)).toBe("requested");
        expect((await rowOf(indexRootId))?.requested).toBe(true);
        held.open();

        expect((await settled(indexRootId, first)).workflowId).not.toBe(first);
        const next = await nextSettled(indexRootId, first);
        expect(next).toMatchObject({ status: "completed", requested: false });
        expect(presentFind(next.result?.items ?? [], (item) => item.id === "group/reads").facts.members).toBe(3);
        const status = await DBOS.getWorkflowStatus(next.workflowId ?? "");
        // A cancel or a delete of the ended attempt with its children must not reach the next attempt.
        expect(status?.parentWorkflowID).toBeUndefined();
    }, 40_000);

    it("writes the notes of the profile under the source, and a second profile replaces them", async () => {
        const indexRootId = await newSource(READS);
        caseOf(indexRootId, [submission(indexRootId, await setIdOf(indexRootId, "raw/")), reply([text("done")])]);
        expect(await trigger(indexRootId)).toBe("started");
        await settled(indexRootId, await runningWorkflowOf(indexRootId));

        const first = await notesOf(indexRootId);
        expect(first).toEqual([
            { target: "dimension", key: "dimension/condition", name: "condition" },
            { target: "group", key: "group/reads", name: "reads" },
            { target: "item", key: "meta/samples.csv", name: null },
        ]);
        (await upsertNotes(pool, { kind: "index_root", indexRootId }, [groupNote("group/gone")]))._unsafeUnwrap();

        await stage(indexRootId, { "raw/s9.fastq": fastq("s9") });
        expect(await trigger(indexRootId)).toBe("started");
        await settled(indexRootId, await runningWorkflowOf(indexRootId));

        expect(await notesOf(indexRootId)).toEqual(first);
    }, 30_000);

    it("deletes the notes of the sources at their removal, and keeps the notes of another source", async () => {
        const indexRootId = await newSource(READS);
        const removedId = rig.nextWorkflowId("src-removed-");
        const otherId = rig.nextWorkflowId("src-other-");
        for (const id of [removedId, otherId]) {
            await pool.query("INSERT INTO cortex_index_root_profiles (index_root_id, status) VALUES ($1, 'pending')", [id]);
            (await upsertNotes(pool, { kind: "index_root", indexRootId: id }, [groupNote("group/g")]))._unsafeUnwrap();
        }
        caseOf(indexRootId, [submission(indexRootId, await setIdOf(indexRootId, "raw/")), reply([text("done")])]);
        expect(await trigger(indexRootId)).toBe("started");
        await settled(indexRootId, await runningWorkflowOf(indexRootId));
        expect(await notesOf(indexRootId)).not.toEqual([]);

        (await removeIndexRootProfiles({ pool, logger: silentLogger }, { indexRootIds: [indexRootId, removedId] }))._unsafeUnwrap();

        expect(await notesOf(indexRootId)).toEqual([]);
        expect(await notesOf(removedId)).toEqual([]);
        expect(await rowOf(indexRootId)).toBeUndefined();
        expect(await notesOf(otherId)).toHaveLength(1);
    }, 30_000);

    it("writes no note for an attempt after a removal that did not see it deleted the row of the source", async () => {
        const indexRootId = await newSource(READS);
        const held = gate();
        caseOf(indexRootId, [held.step(submission(indexRootId, await setIdOf(indexRootId, "raw/"))), reply([text("done")])]);
        expect(await trigger(indexRootId)).toBe("started");
        const workflowId = await runningWorkflowOf(indexRootId);
        await held.entered;

        // The delete of a removal whose read of the rows came before the claim, thus it cancelled no workflow.
        (await deleteIndexRootProfiles(pool, [indexRootId]))._unsafeUnwrap();
        held.open();
        await DBOS.retrieveWorkflow(workflowId).getResult();

        expect(await rowOf(indexRootId)).toBeUndefined();
        expect(await notesOf(indexRootId)).toEqual([]);
    }, 30_000);

    it("leaves no note of a source that a removal deletes while its profile writes the notes", async () => {
        const indexRootId = await newSource(READS);
        caseOf(indexRootId, [submission(indexRootId, await setIdOf(indexRootId, "raw/")), reply([text("done")])]);
        const replace = holdNextEmbedding();
        const ended = bodyEnd(indexRootId);
        expect(await trigger(indexRootId)).toBe("started");
        const workflowId = await runningWorkflowOf(indexRootId);
        await replace.entered;

        (await removeIndexRootProfiles({ pool, logger: silentLogger }, { indexRootIds: [indexRootId] }))._unsafeUnwrap();
        replace.open();
        await ended;

        expect((await DBOS.getWorkflowStatus(workflowId))?.status).toBe("CANCELLED");
        expect(await rowOf(indexRootId)).toBeUndefined();
        expect(await notesOf(indexRootId)).toEqual([]);
    }, 30_000);

    it("leaves no note without a profile row when a separate delete of the notes fails", async () => {
        const indexRootId = rig.nextWorkflowId("src-removal-fails-");
        await indexedSource(indexRootId);

        // A removal that sends a separate delete of the notes fails there, after it deleted the row of the profile.
        const removed = await removeIndexRootProfiles(
            { pool: failingStatement("DELETE FROM cortex_file_notes "), logger: silentLogger },
            { indexRootIds: [indexRootId] },
        );
        // Whether the removal fails or not, the notes must not outlive the profile row.
        removed.match(
            () => undefined,
            () => undefined,
        );

        const { rows } = await pool.query<{ n: number }>(
            "SELECT count(*)::int AS n FROM cortex_file_notes n WHERE n.owner_id = $1 AND NOT EXISTS (SELECT FROM cortex_index_root_profiles p WHERE p.index_root_id = n.owner_id)",
            [indexRootId],
        );
        expect(rows).toEqual([{ n: 0 }]);
    });

    it("deletes the notes of the earlier profile when a trigger finds no file", async () => {
        const indexRootId = await newSource(READS);
        caseOf(indexRootId, [submission(indexRootId, await setIdOf(indexRootId, "raw/")), reply([text("done")])]);
        expect(await trigger(indexRootId)).toBe("started");
        await settled(indexRootId, await runningWorkflowOf(indexRootId));
        expect(await notesOf(indexRootId)).not.toEqual([]);

        await rm(join(indexRootPath(indexRootId), "files"), { recursive: true });

        expect(await emptied(indexRootId)).toMatchObject({ status: "completed", result: null });
        expect(await notesOf(indexRootId)).toEqual([]);
        expect((await pool.query("SELECT path FROM cortex_items WHERE owner_id = $1", [indexRootId])).rows).toEqual([]);
    }, 30_000);

    it("deletes the notes of the earlier profile when the next attempt finds no file", async () => {
        const indexRootId = await newSource(READS);
        const held = gate();
        caseOf(indexRootId, [held.step(submission(indexRootId, await setIdOf(indexRootId, "raw/"))), reply([text("done")])]);
        expect(await trigger(indexRootId)).toBe("started");
        const first = await runningWorkflowOf(indexRootId);
        await held.entered;
        await rm(join(indexRootPath(indexRootId), "files"), { recursive: true });
        expect(await trigger(indexRootId)).toBe("requested");

        held.open();
        await settled(indexRootId, first);
        await nextSettled(indexRootId, first);

        expect(await notesOf(indexRootId)).toEqual([]);
    }, 30_000);

    it("cancels a profile that a removal meets, and leaves no row", async () => {
        const indexRootId = await newSource(READS);
        const held = gate();
        caseOf(indexRootId, [held.step(submission(indexRootId, await setIdOf(indexRootId, "raw/"))), reply([text("done")])]);
        expect(await trigger(indexRootId)).toBe("started");
        const workflowId = await runningWorkflowOf(indexRootId);
        await held.entered;

        (await removeIndexRootProfiles({ pool, logger: silentLogger }, { indexRootIds: [indexRootId] }))._unsafeUnwrap();
        held.open();

        await expect(DBOS.retrieveWorkflow(workflowId).getResult()).rejects.toThrow("cancelled");
        expect((await DBOS.getWorkflowStatus(workflowId))?.status).toBe("CANCELLED");
        expect(await rowOf(indexRootId)).toBeUndefined();
    }, 30_000);

    it("removes sources of which one profile runs: cancels that profile only, and leaves no row and no note of each", async () => {
        const runningId = await newSource(READS);
        const completedId = await newSource(READS);
        caseOf(completedId, [submission(completedId, await setIdOf(completedId, "raw/")), reply([text("done")])]);
        expect(await trigger(completedId)).toBe("started");
        const completedWorkflow = await runningWorkflowOf(completedId);
        await settled(completedId, completedWorkflow);
        const emptyId = await newSource({});
        caseOf(emptyId, []);
        await emptied(emptyId);
        const waiting = gate();
        caseOf(runningId, [waiting.step(submission(runningId, await setIdOf(runningId, "raw/"))), reply([text("done")])]);
        expect(await trigger(runningId)).toBe("started");
        const runningWorkflow = await runningWorkflowOf(runningId);
        await waiting.entered;

        (await removeIndexRootProfiles({ pool, logger: silentLogger }, { indexRootIds: [runningId, completedId, emptyId, runningId] }))._unsafeUnwrap();
        waiting.open();

        await expect(DBOS.retrieveWorkflow(runningWorkflow).getResult()).rejects.toThrow("cancelled");
        expect((await DBOS.getWorkflowStatus(completedWorkflow))?.status).toBe("SUCCESS");
        expect((await readIndexRootProfiles(pool, [runningId, completedId, emptyId]))._unsafeUnwrap()).toEqual([]);
        expect([...(await notesOf(runningId)), ...(await notesOf(completedId))]).toEqual([]);
    }, 30_000);

    it("removes the profiles of a set of sources with two statements when no profile runs, refuses more ids than the bound, and counts a repeated id once", async () => {
        const indexRootIds = Array.from({ length: INDEX_ROOT_PROFILE_REMOVAL_MAX_IDS }, () => rig.nextWorkflowId("src-many-"));
        await pool.query({
            text: "INSERT INTO cortex_index_root_profiles (index_root_id, status) SELECT unnest($1::text[]), 'pending'",
            values: [indexRootIds],
        });
        for (const indexRootId of indexRootIds.slice(0, 3)) {
            (await upsertNotes(pool, { kind: "index_root", indexRootId }, [groupNote("group/g")]))._unsafeUnwrap();
        }
        const counted = countingQuerier(pool);

        const refused = await removeIndexRootProfiles({ pool: counted.querier, logger: silentLogger }, { indexRootIds: [...indexRootIds, "one-more"] });
        expect(refused._unsafeUnwrapErr()).toEqual({ kind: "invalid", reason: `a removal names more than ${INDEX_ROOT_PROFILE_REMOVAL_MAX_IDS} index roots` });
        expect(counted.calls()).toBe(0);
        expect((await readIndexRootProfiles(pool, indexRootIds))._unsafeUnwrap()).toHaveLength(INDEX_ROOT_PROFILE_REMOVAL_MAX_IDS);

        (
            await removeIndexRootProfiles({ pool: counted.querier, logger: silentLogger }, { indexRootIds: [...indexRootIds, ...indexRootIds.slice(0, 1)] })
        )._unsafeUnwrap();

        expect(counted.calls()).toBe(2);
        expect((await readIndexRootProfiles(pool, indexRootIds))._unsafeUnwrap()).toEqual([]);
        expect(await notesOf(presentAt(indexRootIds, 0, "the first source"))).toEqual([]);
    });

    it("reuses the profile of a source that a second project attaches, and starts none", async () => {
        const indexRootId = await newSource(READS);
        caseOf(indexRootId, [submission(indexRootId, await setIdOf(indexRootId, "raw/")), reply([text("done")])]);
        expect(await trigger(indexRootId)).toBe("started");
        const profiled = await settled(indexRootId, await runningWorkflowOf(indexRootId));

        const projectP = rig.nextWorkflowId("p-");
        const projectQ = rig.nextWorkflowId("q-");
        projects.set(projectP, [indexRootId]);
        projects.set(projectQ, [indexRootId]);
        const read = async (projectId: string): Promise<IndexRootProfile[]> => {
            const view = await resolveProjectView({
                identity: { user: "u-1", org: "org-1" },
                scope: { kind: "analysis", analysisId: rig.nextWorkflowId("an-"), projectId },
                auth: makeLocalAuth(),
            });
            return (
                await readIndexRootProfiles(
                    pool,
                    view.project.indexRoots.map((indexRoot) => indexRoot.indexRootId),
                )
            )._unsafeUnwrap();
        };

        expect(await read(projectP)).toEqual([profiled]);
        expect(await read(projectQ)).toEqual([profiled]);
        expect(await rowOf(indexRootId)).toEqual(profiled);
    }, 30_000);

    it("fails a profile whose model needs a person, and no paused row waits for it", async () => {
        const indexRootId = await newSource(READS);
        caseOf(indexRootId, [{ fail: Object.assign(new Error("HTTP 402"), { statusCode: 402 }) }]);
        expect(await trigger(indexRootId)).toBe("started");
        const workflowId = await runningWorkflowOf(indexRootId);

        const row = await settled(indexRootId, workflowId);

        expect(row.status).toBe("failed");
        expect(row.error).not.toBeNull();
        const { rows } = await pool.query<{ n: number }>("SELECT count(*)::int AS n FROM cortex_paused_work WHERE index_root_id = $1", [indexRootId]);
        expect(rows).toEqual([{ n: 0 }]);
    }, 30_000);
});

describe("the refusals of the trigger", () => {
    it("refuses a source that the view of the source scope does not hold, and makes no row and no tree", async () => {
        const indexRootId = rig.nextWorkflowId("src-unheld-");

        const outcome = await triggerIndexRootProfile(triggerDeps, { auth: makeLocalAuth(), indexRootId });

        expect(outcome._unsafeUnwrapErr()).toMatchObject({ kind: "failed", gate: "resolveProjectView" });
        expect(await rowOf(indexRootId)).toBeUndefined();
        await expect(stat(join(indexRootPath(indexRootId), "profile"))).rejects.toThrow("ENOENT");
    });

    it("refuses the reserved id and an unsafe id before the run authorizer", async () => {
        for (const indexRootId of ["project", "../escape"]) {
            const outcome = await triggerIndexRootProfile(triggerDeps, { auth: makeLocalAuth(), indexRootId });
            expect(outcome._unsafeUnwrapErr()).toMatchObject({ kind: "failed", gate: "resolveProjectView" });
        }
        expect((await readIndexRootProfiles(pool, ["project", "../escape"]))._unsafeUnwrap()).toEqual([]);
    });
});

describe("the work of an analysis", () => {
    it("holds no source profile", async () => {
        const indexRootId = await newSource({});
        caseOf(indexRootId, []);
        await emptied(indexRootId);

        const { rows } = await pool.query<{ n: number }>("SELECT count(*)::int AS n FROM cortex_analysis_state");
        expect(rows).toEqual([{ n: 0 }]);
        expect(presentAt((await readIndexRootProfiles(pool, [indexRootId]))._unsafeUnwrap(), 0).indexRootId).toBe(indexRootId);
    });
});
