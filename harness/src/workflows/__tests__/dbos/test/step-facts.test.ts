/**
 * The facts of what a step made and read (provenance-recorder spec), with the real engine, the real body of a step, and the real tools of its
 * agent. The model is a script, and the sandbox is a fake that keeps the result of each exec id, as the server does. The recorder
 * keeps the rows and sends nothing.
 */

import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { DBOS } from "@dbos-inc/dbos-sdk";
import { errAsync, okAsync, ResultAsync } from "neverthrow";

import { executionLeft } from "../../../../__tests__/setup/dbos-crash.js";
import { setupDbosForTests, type DbosTestRig } from "../../../../__tests__/setup/dbos.js";
import { asKept, keepingRecorder, keptFacts } from "../../../../__tests__/setup/prov-facts.js";
import { makeFakeWorkspaceFs } from "../../../../agents/sandbox/__fixtures__/deps.js";
import { makeLocalAuth } from "../../../../auth/local-auth-context.js";
import { createLocalRunAuthorizer } from "../../../../auth/local-run-authorizer.js";
import { testCatalogServices, testStepSetup } from "../../../../catalog/memory.js";
import type { ArtifactRegistry } from "../../../../execution/artifact-registry.js";
import { createNoopArtifactRegistry } from "../../../../execution/noop-artifact-registry.js";
import { computeSha256 } from "../../../../lib/fs-helpers.js";
import type { ProvFact } from "../../../../provenance/event-map.js";
import { type FileRead, Sha256Schema } from "../../../../provenance/file-name.js";
import type { ProvFactKeeper } from "../../../../provenance/recorder.js";
import { fakeLeases, leaseOverClient } from "../../../../sandbox/__fixtures__/leases.js";
import { execPastDeadline } from "../../../../sandbox/__fixtures__/lost-exec.js";
import type { SandboxClient } from "../../../../sandbox/client.js";
import type { ExecResult } from "../../../../sandbox/types.js";
import { insertRun, queryStepsByRun, upsertAnalysis } from "../../../../state/index.js";
import { queryDatasets } from "../../../../state/outputs.js";
import { callTools, reply, scriptedModel, text, toolCall } from "../../../../testing.js";
import { EMPTY_PROJECT_VIEW, type ProjectView } from "../../../../workspace/project-view.js";
import { runSandboxStepBody, type SandboxStepDeps, type SandboxStepInput, type SandboxStepResult } from "../../../sandbox-step.js";

setDefaultTimeout(60_000);

// An engine that an earlier test file launched refuses a registration. A plain shutdown keeps the workflows that are
// registered, and `beforeAll` launches the engine again.
if (DBOS.isInitialized()) await DBOS.shutdown();

const STEP = "de";
const SUMMARY = "The table is in out.csv.";
const DIGEST = `blake3-256k:${"0a".repeat(32)}`;

/** A place of the second command, or of the end of the step, where the first execution stops. */
type CrashPlace = "before the second command ran" | "after the second command ran" | "after the facts were kept";

type StepCase = { readonly input: SandboxStepInput; readonly deps: SandboxStepDeps };
const cases = new Map<string, StepCase>();
let rig: DbosTestRig;
let workspaceRoot: string;

const step = DBOS.registerWorkflow(
    async (runId: string): Promise<SandboxStepResult> => {
        const current = cases.get(runId);
        if (current === undefined) throw new Error(`no case for the run ${runId}`);
        return await runSandboxStepBody(current.input, current.deps);
    },
    { name: "step-facts-sandbox-step" },
);

beforeAll(async () => {
    rig = await setupDbosForTests("step_facts");
    workspaceRoot = await mkdtemp(join(tmpdir(), "step-facts-"));
});

afterAll(async () => {
    await rig.drop();
    await rm(workspaceRoot, { recursive: true, force: true });
});

type StepOpts = {
    readonly crash?: CrashPlace;
    /** What cuts the second command off after it wrote its file. */
    readonly cutOff?: "the machine dies" | "the deadline passes";
    /** The name and the text of each file that the second command writes beside its table. */
    readonly more?: Readonly<Record<string, string>>;
    readonly hasLog?: boolean;
    readonly registry?: Partial<Pick<ArtifactRegistry, "register" | "versionsRead" | "readsOf">>;
    /** The files outside the folder of the step that the second command reads, by the id of the analysis. */
    readonly readsOutside?: (analysisId: string) => readonly string[];
    readonly view?: ProjectView;
    /** The machine that a release does not remove. The real release only logs it. */
    readonly hasMachineLeft?: boolean;
};

/**
 * Run a step to its end: it writes a script, runs it, edits it, and runs it again. With a crash, the first execution stops at the
 * place, and a second one continues the step.
 */
async function runStep({ crash, cutOff, more = {}, hasLog = true, registry, readsOutside, view = EMPTY_PROJECT_VIEW, hasMachineLeft = false }: StepOpts = {}) {
    const [analysisId, runId] = [randomUUID(), randomUUID()];
    const readFiles = makeFakeWorkspaceFs();
    const workspaceFs = { ...readFiles, readAccess: { ...readFiles.readAccess, view: () => okAsync(view) } };
    const dir = join(workspaceRoot, "runs", runId, STEP);
    await mkdir(join(dir, "work"), { recursive: true });
    (await upsertAnalysis(rig.pool, analysisId))._unsafeUnwrap();
    (await insertRun(rig.pool, { runId, analysisId, planId: null, workflowName: "executeAnalysis" }))._unsafeUnwrap();

    const reached = Promise.withResolvers<undefined>();
    const stopped = Promise.withResolvers<undefined>();
    let crashes = 0;
    const crashAt = async (place: CrashPlace): Promise<void> => {
        if (place !== crash || crashes > 0) return;
        crashes++;
        reached.resolve(undefined);
        await stopped.promise;
        throw new Error("the process stopped");
    };

    const results = new Map<string, ExecResult>();
    let runs = 0;
    const exec: SandboxClient["exec"] = async (...args) => {
        const execId = `${String(DBOS.workflowID)}:${String(DBOS.stepID)}`;
        const isSecond = results.size === 1 && !results.has(execId);
        if (isSecond) await crashAt("before the second command ran");
        let result = results.get(execId);
        if (result === undefined) {
            runs++;
            const table = { "out.csv": `table ${String(runs)}` };
            const written = Object.entries(isSecond ? { ...table, ...more } : table);
            for (const [name, content] of written) {
                await mkdir(dirname(join(dir, "work", name)), { recursive: true });
                await writeFile(join(dir, "work", name), content);
            }
            if (isSecond && cutOff === "the deadline passes") return await execPastDeadline(...args);
            const entry = (name: string) => ({ path: `/${analysisId}/runs/${runId}/${STEP}/work/${name}`, layers: ["inotify", "preload"] });
            const outside = isSecond ? (readsOutside?.(analysisId) ?? []) : [];
            const reads = [entry("de.R"), ...outside.map((path) => ({ path, layers: ["preload"] }))];
            const provenance = { disabled: false, reads, writes: written.map(([name]) => entry(name)), deletes: [] };
            result =
                isSecond && cutOff === "the machine dies"
                    ? { execId, exitCode: null, durationMs: null, stdout: "", stderr: "", timedOut: false, syntheticFailure: { reason: "sandbox-lost" } }
                    : { execId, exitCode: 0, durationMs: 7, stdout: "", stderr: "", timedOut: false, provenance };
            results.set(execId, result);
        }
        if (isSecond) await crashAt("after the second command ran");
        return result;
    };

    const recorder = keepingRecorder(rig.pool);
    const provRecorder: ProvFactKeeper = {
        ...recorder,
        recordOnce: (...args) => recorder.recordOnce(...args).andThen(() => ResultAsync.fromSafePromise(crashAt("after the facts were kept"))),
    };
    const { provider } = scriptedModel([
        callTools(toolCall("c1", "write_file", { path: "de.R", content: "one" })),
        callTools(toolCall("c2", "execute_command", { command: ["Rscript", "de.R"] })),
        callTools(toolCall("c3", "write_file", { path: "de.R", content: "two" })),
        callTools(toolCall("c4", "execute_command", { command: ["Rscript", "de.R"] })),
        reply([text("done")]),
        reply([text("no notes")]),
        callTools(toolCall("s1", "submit", { summary: SUMMARY })),
        reply([text("done")]),
    ]);
    const roots = { resolveWorkspaceRoot: () => Promise.resolve(workspaceRoot), resolveProjectView: () => Promise.resolve(EMPTY_PROJECT_VIEW) };
    const leases = fakeLeases(leaseOverClient({ exec }, { sandboxId: "sbx-step-facts", host: "127.0.0.1", port: 8765, backend: "docker" }));
    cases.set(runId, {
        input: {
            setup: testStepSetup(),
            analysisId,
            runId,
            stepId: STEP,
            title: "The step",
            agentId: "analyst",
            dependsOn: [],
            level: 0,
            prompt: "run the step",
            runSession: {
                identity: { user: "u-1", org: "org-1" },
                scope: { kind: "analysis", analysisId, projectId: "p1" },
                provenance: { agentId: "executeAnalysis", callPath: ["executeAnalysis"] },
                runFrame: { runId, stepId: STEP },
                auth: makeLocalAuth(),
            },
        },
        deps: {
            pool: rig.pool,
            runAuthorizer: createLocalRunAuthorizer(),
            provider,
            embedding: { dimensions: 3, embed: (texts) => okAsync(texts.map(() => [0, 0, 0])) },
            leases: {
                ...leases,
                hasLiveSandbox: (of) => Promise.resolve(hasMachineLeft && of.analysisId === analysisId && of.leaseKey === `${runId}-${STEP}`),
            },
            artifactRegistry: { ...createNoopArtifactRegistry(roots), ...registry },
            workspaceFs,
            resolveWorkspaceRoot: roots.resolveWorkspaceRoot,
            model: "test-model",
            services: testCatalogServices(),
            agentDeps: { provider, pool: rig.pool, toolchainSource: "store", workspaceFs, model: "test-model" },
            resolveStepDir: () => Promise.resolve(dir),
            provRecorder: hasLog ? provRecorder : undefined,
        },
    });

    const workflowID = `${runId}-${STEP}`;
    let handle = await DBOS.startWorkflow(step, { workflowID })(runId);
    if (crash !== undefined) {
        await reached.promise;
        await DBOS.cancelWorkflow(workflowID);
        stopped.resolve(undefined);
        await executionLeft(workflowID);
        handle = await DBOS.resumeWorkflow(workflowID);
    }
    const outcome = await handle.getResult().then(
        ({ status }) => status,
        () => "failed",
    );
    return { analysisId, runId, workflowID, outcome, runs: () => runs, kept: await keptFacts(rig.pool, analysisId) };
}

/** The facts of the step with no crash. After a cut off, nobody knows what the second command did. */
function expectedOf(
    { analysisId, runId }: Awaited<ReturnType<typeof runStep>>,
    {
        cutOff,
        more = {},
        inputs = [],
        files = [],
        word = "no-host-record",
    }: Pick<StepOpts, "cutOff" | "more"> & { readonly inputs?: readonly FileRead[]; readonly files?: readonly FileRead[]; readonly word?: string } = {},
): ProvFact[] {
    const place = { analysisId, runId, stepId: STEP };
    const by = { model: "scripted-model" };
    const file = (name: string, content: string, isOutput: boolean) => {
        const hash = Sha256Schema.parse(computeSha256(Buffer.from(content)));
        return { path: `runs/${runId}/${STEP}/${name}`, hash, size: content.length, identity: { analysisId, runId, version: isOutput ? undefined : hash } };
    };
    const [first, last, table, summary] = [
        file("work/de.R", "one", false),
        file("work/de.R", "two", true),
        file("work/out.csv", "table 2", true),
        file("summary.md", SUMMARY, true),
    ];
    const tables = [table, ...Object.entries(more).map(([name, content]) => file(`work/${name}`, content, true))];
    const written = (written: ReturnType<typeof file>, callId: string): ProvFact => ({
        type: "step_file_written",
        ...place,
        file: written,
        by: { ...by, callId, tool: "write_file" },
    });
    const command = { type: "command_executed", ...place, ...by, command: "Rscript", args: ["de.R"] } as const;
    const ran = { ...command, scriptPath: first.path, exitCode: 0, durationMs: 7 };
    return [
        written(first, "c1"),
        { ...ran, callId: "c2", inputs: [{ ...first, read: {} }], outputs: [] },
        written(last, "c3"),
        ...(cutOff !== undefined
            ? ([
                  { ...command, callId: "c4", exitCode: -1, inputs: [], outputs: [] },
                  { type: "step_file_written", ...place, file: table, by: "step" },
              ] satisfies ProvFact[])
            : ([
                  { ...ran, callId: "c4", inputs: [{ ...last, read: {} }, ...inputs], outputs: tables },
                  ...tables.map((file): ProvFact => ({ type: "step_file_written", ...place, file, by: "command" })),
              ] satisfies ProvFact[])),
        { type: "step_file_written", ...place, file: summary, by: "step" },
        ...files.map((file): ProvFact => ({ type: "step_file_read", ...place, file })),
        { type: "step_reads", ...place, reads: cutOff === undefined ? word : "no-frame" },
    ];
}

describe("the facts of a step", () => {
    it("has each version of a script, each command, and each result of a step", async () => {
        const run = await runStep();

        expect(run.outcome).toBe("complete");
        expect(run.kept).toEqual(asKept(expectedOf(run)));
    });

    it.each<[CrashPlace, string]>([
        ["before the second command ran", "A crash in the middle of a step"],
        ["after the second command ran", "A crash between a command and its record"],
        ["after the facts were kept", "A crash after the registration"],
    ])("has the same facts when the process stops %s (scenario: %s)", async (crash) => {
        const run = await runStep({ crash });

        expect(run.outcome).toBe("complete");
        expect(run.runs()).toBe(2);
        expect(run.kept).toEqual(asKept(expectedOf(run)));
    });

    it.each([
        ["the machine dies", "A command with no file"],
        ["the deadline passes", "A command past its deadline"],
    ] as const)("has the command, and no writer of its file, when %s under it (scenario: %s)", async (cutOff) => {
        const run = await runStep({ cutOff });

        expect(run.outcome).toBe("complete");
        expect(run.kept).toEqual(asKept(expectedOf(run, { cutOff })));
    });

    it("names each member of a folder that is one dataset, with the command that made it", async () => {
        const folder = "output/store.zarr";
        const more = { [`${folder}/zarr.json`]: '{"zarr_format":3,"node_type":"group"}', [`${folder}/c/0`]: "chunk" };
        const run = await runStep({ more });

        const path = `runs/${run.runId}/${STEP}/work/${folder}`;
        const items = (await queryDatasets(rig.pool, { kind: "analysis", analysisId: run.analysisId }, [path]))._unsafeUnwrap();
        expect(items.get(path)).toMatchObject({ kind: "zarr", files: 2 });
        expect(run.kept).toEqual(asKept(expectedOf(run, { more })));
    });

    it("keeps no fact of a step whose registration the host refuses (scenario: A registration that the host refuses)", async () => {
        const run = await runStep({ registry: { register: () => errAsync({ reason: "the host refuses the files", suspend: false }) } });

        expect((await queryStepsByRun(rig.pool, run.runId))._unsafeUnwrap()).toMatchObject([{ stepId: STEP, status: "failed" }]);
        expect(run.kept).toEqual([]);
    });

    it("names a file as an output also when the host did not store it (scenario: A file that the host did not store)", async () => {
        const register: ArtifactRegistry["register"] = ({ runId, stepId }) => {
            const notCounted = [{ path: `runs/${runId}/${stepId}/work/out.csv`, error: "the file is too large" }];
            return okAsync({ registered: [], failed: [], failedCount: 0, notCounted });
        };
        const run = await runStep({ registry: { register } });

        expect(run.outcome).toBe("complete");
        expect(run.kept).toEqual(asKept(expectedOf(run)));
    });

    it("has each file outside the folder that a command read, with the version of the first execution (scenario: A step reads files of other places)", async () => {
        const other = randomUUID();
        const view: ProjectView = {
            ...EMPTY_PROJECT_VIEW,
            project: { indexRoots: [{ indexRootId: "s1", name: "s1", root: { hostPath: "/s1" }, protected: false }] },
            siblings: [{ analysisId: other, name: "other", output: null, outputsProtected: false }],
        };
        // The files change between the two executions, and the second one must not name the new versions.
        let executions = 0;
        const registry: StepOpts["registry"] = {
            versionsRead: (_step, paths) => {
                if (paths.includes("/project/s1/counts.csv")) executions++;
                return okAsync(paths.map(() => ({ kind: "version", version: `v${String(executions)}`, size: 5 })));
            },
            readsOf: () => {
                const counts = { indexRootId: "s1", path: "counts.csv", version: `v${String(executions)}`, size: 5, digest: DIGEST };
                return okAsync({ kind: "known", files: [counts], isEndMissing: false });
            },
        };
        const readsOutside = (analysisId: string) => ["/project/s1/counts.csv", `/${other}/data/x.csv`, `/${analysisId}/data/own.csv`, "/usr/lib/R/x.so"];

        const run = await runStep({ crash: "after the facts were kept", registry, readsOutside, view });

        const read = (path: string, analysisId?: string): FileRead => ({
            path,
            identity: { analysisId, version: "version:v1" },
            read: { version: "version:v1" },
        });
        const [counts, ...ofAnalyses] = [read("/project/s1/counts.csv"), read("data/x.csv", other), read("data/own.csv", run.analysisId)];
        const whole = { ...counts, read: { ...counts.read, digest: DIGEST } };
        expect({ outcome: run.outcome, executions }).toEqual({ outcome: "complete", executions: 2 });
        expect(run.kept).toEqual(asKept(expectedOf(run, { inputs: [counts, ...ofAnalyses], files: [whole, ...ofAnalyses], word: "complete" })));
    });

    it("does not call the reads complete when the machine of the step stays (scenario: The word of the reads of a step)", async () => {
        const run = await runStep({ registry: { readsOf: () => okAsync({ kind: "known", files: [], isEndMissing: false }) }, hasMachineLeft: true });

        expect(run.outcome).toBe("complete");
        expect(run.kept).toEqual(asKept(expectedOf(run, { word: "end-missing" })));
    });

    it("does the same durable operations with a log and with none (scenario: A step on a host with no log)", async () => {
        const [withLog, withNone] = [await runStep(), await runStep({ hasLog: false })];

        const operationsOf = async (workflowID: string) => {
            const steps = (await DBOS.listWorkflowSteps(workflowID)) ?? [];
            return { names: steps.map(({ name }) => name), hasLooks: JSON.stringify(steps.map(({ output }) => output)).includes('"looks"') };
        };
        const operations = await operationsOf(withLog.workflowID);
        expect(operations.hasLooks).toBe(true);
        expect(await operationsOf(withNone.workflowID)).toEqual({ names: operations.names, hasLooks: false });
        expect(withNone).toMatchObject({ outcome: "complete", kept: [] });
    });
});
