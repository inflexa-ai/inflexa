/**
 * The body of the profile of an index root inside its DBOS workflow (data-profile-init and index-root-data-profile
 * specs): the lease of the profiler, its first message, the submission that the profile records, the failures, the
 * recovery, the pause of an outage, and the cancel. The trigger, the ledger, and the removal are in
 * `index-root-profile.test.ts`.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { gzipSync } from "node:zlib";

import { APICallError } from "ai";
import { DBOS } from "@dbos-inc/dbos-sdk";
import { errAsync, okAsync } from "neverthrow";

import { setupDbosForTests, type DbosTestRig } from "../../__tests__/setup/dbos.js";
import { silentLogger } from "../../__tests__/setup/logger.js";
import { makeFakeSandboxClient } from "../../agents/sandbox/__fixtures__/deps.js";
import { makeLocalAuth } from "../../auth/local-auth-context.js";
import type { LlmUsageRecord, UsageRecorder } from "../../billing/usage-recorder.js";
import { createInMemoryCatalog, testCatalogServices } from "../../catalog/memory.js";
import type { DataProfileResult } from "../../contracts/data-profile.js";
import { presentAt, presentFind } from "../../lib/present.js";
import { createDbosRunLauncher } from "../../execution/dbos-run-launcher.js";
import type { ResolveRequestHeaders } from "../../providers/request-headers.js";
import { fakeLeases, leaseOverClient, type FakeLease } from "../../sandbox/__fixtures__/leases.js";
import type { ExecRequest, ExecResult, SandboxRef } from "../../sandbox/types.js";
import { claimIndexRootProfile, readIndexRootProfiles, type IndexRootProfile } from "../../state/index-root-profiles.js";
import { queryPausesOfWork, type PauseRecord } from "../../state/paused-work.js";
import { callTools, reply, scriptedModel, text, toolCall, type ScriptedReply, type ScriptStep } from "../../testing.js";
import { diskReads } from "../../workspace/__fixtures__/read-access.js";
import { createWorkspaceFilesystem } from "../../workspace/filesystem.js";
import type { ResolveProjectView } from "../../workspace/project-view.js";
import {
    nextIndexRootProfileWorkflowId,
    runIndexRootProfileBody,
    type IndexRootProfileDeps,
    type IndexRootProfileWorkflowInput,
} from "../index-root-profile.js";
import { QUIET_LOOK } from "../__fixtures__/look-ports.js";

if (DBOS.isInitialized()) {
    await DBOS.shutdown();
}

const cases = new Map<string, IndexRootProfileDeps>();

const profileWorkflow: (input: IndexRootProfileWorkflowInput) => Promise<void> = DBOS.registerWorkflow(
    async (input: IndexRootProfileWorkflowInput): Promise<void> => {
        const deps = cases.get(input.indexRootId);
        if (deps === undefined) throw new Error(`no case for ${input.indexRootId}`);
        await runIndexRootProfileBody(input, { ...deps, workflow: profileWorkflow });
    },
    { name: "data-profile-body-test" },
);

let rig: DbosTestRig;
let root: string;

beforeAll(async () => {
    rig = await setupDbosForTests("data_profile_body");
    root = await mkdtemp(join(tmpdir(), "harness-profile-body-"));
});

afterAll(async () => {
    await rig.drop();
    await rm(root, { recursive: true, force: true });
});

const PARQUET = await readFile(new URL("../../report-model/__fixtures__/sample.parquet", import.meta.url));
const COUNTS = Buffer.from("gene,count\nTP53,7\nBRCA1,3\n");
const ONE_TABLE = { "counts.csv": COUNTS };

/** A BAM: a gzip stream that opens with the magic, the length of the header text, and a SAM header. */
function bam(): Buffer {
    const header = "@HD\tVN:1.6\tSO:coordinate\n@SQ\tSN:chr1\tLN:1000\n";
    const length = Buffer.alloc(4);
    length.writeInt32LE(header.length);
    return gzipSync(Buffer.concat([Buffer.from("BAM\u0001", "latin1"), length, Buffer.from(header)]));
}

const HOST_READABLE: Record<string, Buffer> = {
    ...ONE_TABLE,
    "notes.txt": Buffer.from("Sample collection notes.\nAll samples are from one site.\n"),
    "calls.vcf": Buffer.from("##fileformat=VCFv4.2\n#CHROM\tPOS\tID\tREF\tALT\tQUAL\tFILTER\tINFO\tFORMAT\tS1\n1\t100\t.\tA\tG\t50\tPASS\t.\tGT\t0/1\n"),
    "reads.bam": bam(),
    "table.parquet": PARQUET,
};

/** An h5ad that opens with the HDF5 magic and holds nothing else. */
const MALFORMED_H5AD = Buffer.concat([Buffer.from([0x89, 0x48, 0x44, 0x46, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(56)]);

const MACHINE: SandboxRef = { sandboxId: "sb-test", host: "127.0.0.1", port: 8765, backend: "docker" };

/** A lease with no grant, over a client that records each command. */
function recordingLease(): { readonly lease: FakeLease; readonly commands: ExecRequest[] } {
    const commands: ExecRequest[] = [];
    const client = {
        ...makeFakeSandboxClient(),
        exec(_ref: unknown, request: ExecRequest): Promise<ExecResult> {
            commands.push(request);
            return Promise.resolve({ execId: "wf:1", exitCode: 0, stdout: "42 total\n", stderr: "", durationMs: 1, timedOut: false });
        },
    };
    return { lease: leaseOverClient(client, MACHINE, { held: false }), commands };
}

type ProfileOpts = {
    readonly files?: Record<string, Buffer>;
    readonly lease?: FakeLease;
    readonly embedding?: IndexRootProfileDeps["embedding"];
    readonly usageRecorder?: UsageRecorder;
    readonly resolveRequestHeaders?: ResolveRequestHeaders;
    /** Default: one short delay. With none, an outage fails the profile. */
    readonly pauseRetryDelaysMs?: readonly number[];
};

type Started = {
    readonly indexRootId: string;
    readonly workflowId: string;
    /** The reasons of each revoke of the run session. */
    readonly revoked: readonly string[];
    /** Each request to the model, as JSON. A replaced script starts at no request. */
    readonly requests: () => string[];
    readonly firstMessage: () => string;
    readonly script: (steps: readonly ScriptStep[]) => void;
    readonly row: () => Promise<IndexRootProfile>;
    readonly ended: () => Promise<IndexRootProfile>;
};

/** Start the profile of a new index root. A step of the script that needs the id of the index root gets it. */
async function start(script: (indexRootId: string) => readonly ScriptStep[], opts: ProfileOpts = {}): Promise<Started> {
    const indexRootId = rig.nextWorkflowId("root-");
    const workflowId = rig.nextWorkflowId("profile-body-");
    const hostPath = join(root, indexRootId);
    for (const [path, bytes] of Object.entries(opts.files ?? ONE_TABLE)) {
        const target = join(hostPath, "files", path);
        await mkdir(dirname(target), { recursive: true });
        await writeFile(target, bytes);
    }
    const resolveProjectView: ResolveProjectView = () =>
        Promise.resolve({
            project: { indexRoots: [{ indexRootId, name: "Study", root: { hostPath }, protected: false }] },
            output: null,
            outputsProtected: false,
            siblings: [],
        });
    const resolveWorkspaceRoot = (id: string): Promise<string> => Promise.resolve(join(root, "analyses", id));
    const revoked: string[] = [];
    let model = scriptedModel(script(indexRootId), { resolveRequestHeaders: opts.resolveRequestHeaders });
    const depsOf = (): IndexRootProfileDeps => ({
        ...QUIET_LOOK,
        logger: silentLogger,
        provider: model.provider,
        pool: rig.pool,
        leases: fakeLeases(opts.lease ?? recordingLease().lease),
        workspaceFs: createWorkspaceFilesystem(diskReads({ resolveProjectView, resolveWorkspaceRoot })),
        resolveWorkspaceRoot,
        resolveProjectView,
        model: "test-model",
        runAuthorizer: {
            authorize: () => {
                throw new Error("the body never authorizes");
            },
            revoke: (_runSession, reason) => {
                revoked.push(reason);
                return okAsync(undefined);
            },
            revokeByMandateId: () => okAsync(undefined),
            suspend: () => okAsync(undefined),
            renew: () => okAsync(undefined),
        },
        services: testCatalogServices(createInMemoryCatalog()),
        embedding: opts.embedding ?? { dimensions: 3, embed: (texts) => okAsync(texts.map(() => [1, 0, 0])) },
        usageRecorder: opts.usageRecorder,
        pauseRetryDelaysMs: opts.pauseRetryDelaysMs ?? [1_000],
        runLauncher: createDbosRunLauncher({ pool: rig.pool }),
        queue: { name: `${rig.schemaName}-profiles`, workerConcurrency: 4 },
    });
    cases.set(indexRootId, depsOf());
    expect((await claimIndexRootProfile(rig.pool, indexRootId, workflowId))._unsafeUnwrap()).toEqual({ kind: "claimed", deadWorkflowId: null });
    await DBOS.startWorkflow(profileWorkflow, { workflowID: workflowId })({
        indexRootId,
        runSession: {
            identity: { user: "embedder-background", org: "org-1" },
            scope: { kind: "index_root", indexRootId },
            provenance: { agentId: "data-profiler", callPath: ["data-profiler"] },
            runFrame: { runId: "data-profile", stepId: "profile" },
            auth: makeLocalAuth(),
        },
    });
    const row = async (): Promise<IndexRootProfile> => presentAt((await readIndexRootProfiles(rig.pool, [indexRootId]))._unsafeUnwrap(), 0);
    return {
        indexRootId,
        workflowId,
        revoked,
        requests: () => model.calls.map((call) => JSON.stringify(call.prompt)),
        firstMessage: () => JSON.stringify(presentAt(model.calls, 0).prompt[1]),
        script: (steps) => {
            model = scriptedModel(steps);
            cases.set(indexRootId, depsOf());
        },
        row,
        ended: async () => {
            await DBOS.retrieveWorkflow(workflowId).getResult();
            return row();
        },
    };
}

/** Run a profile to its end. */
async function profile(script: (indexRootId: string) => readonly ScriptStep[], opts: ProfileOpts = {}): Promise<Started & { readonly end: IndexRootProfile }> {
    const started = await start(script, opts);
    return { ...started, end: await started.ended() };
}

/**
 * Replay the ended profile in place, with the steps before the first step named `name` from their records: the
 * recovery of a process that stopped before that step ended. The row goes back to `running` first.
 */
async function recoverBefore(started: Started, name: string): Promise<IndexRootProfile> {
    const steps = (await DBOS.listWorkflowSteps(started.workflowId)) ?? [];
    const { functionID } = presentFind(steps, (step) => step.name === name, `the step ${name}`);
    expect((await claimIndexRootProfile(rig.pool, started.indexRootId, started.workflowId))._unsafeUnwrap()).toEqual({ kind: "claimed", deadWorkflowId: null });
    await DBOS.rewindWorkflow(started.workflowId, { startStep: functionID });
    return started.ended();
}

const report = (reason: string, id = "r1"): ScriptStep => callTools(toolCall(id, "report", { reason }));
const stop = (): ScriptStep[] => [report("stop")];

/** A submission whose one note groups the file at `path`. */
function submit(id: string, indexRootId: string, summary: string, path = "counts.csv"): ScriptedReply {
    return callTools(
        toolCall(id, "submit_profile", {
            notes: [
                {
                    target: { kind: "group", name: "counts", members: [{ kind: "paths", paths: [`/project/${indexRootId}/${path}`] }] },
                    description: "The count table.",
                    kind: "count-matrix",
                },
            ],
            summary,
            organism: null,
            varies: [],
        }),
    );
}

/** The submission names a path that no file has, thus the submit asks for a repair, and the kept file stays unclaimed. */
const draft = (id: string, indexRootId: string, summary: string): ScriptStep => submit(id, indexRootId, summary, "missing.csv");

const done: ScriptStep = reply([text("done")]);

function summaryAndItems(result: DataProfileResult | null): unknown {
    return result === null ? null : { summary: result.overview?.summary, items: result.items.map((item) => [item.id, item.facts.members]) };
}

describe("the lease of the profile", () => {
    it("leases no sandbox for files that the host reads, and gives their headers and the size of a sandbox in the first message", async () => {
        const { lease, commands } = recordingLease();

        const run = await profile(stop, { files: HOST_READABLE, lease });

        expect(lease.acquired).toEqual([]);
        expect(commands).toEqual([]);
        const first = run.firstMessage();
        expect(first).toContain("No sandbox is held");
        expect(first).toContain("acquire_sandbox");
        expect(first).toContain("2 CPU and 4 GB");
        expect(first).toContain("columns=gene, score, rank");
        expect(first).toContain("sortOrder=coordinate");
        expect(first).toContain("fileformat=VCFv4.2");
        expect(first).toContain("columns=gene, count");
        expect(first).toContain("## Turn budget\\nThis task has 200 model requests.");
    }, 30_000);

    it("leases no sandbox by itself for an HDF5 file and a PDF, and tells the agent that a sandbox can read them", async () => {
        const { lease, commands } = recordingLease();

        const run = await profile(stop, { files: { "cells.h5ad": MALFORMED_H5AD, "paper.pdf": Buffer.from("%PDF-1.7\n%%EOF\n") }, lease });

        expect(lease.acquired).toEqual([]);
        expect(commands).toEqual([]);
        expect(run.firstMessage().split("acquire a sandbox to read this file")).toHaveLength(3);
    }, 30_000);

    it("gives the agent a sandbox of the fixed size for a command, and releases it when the profile fails", async () => {
        const { lease, commands } = recordingLease();
        const command = { command: "wc -l counts.csv" };

        const run = await profile(
            () => [
                callTools(toolCall("c1", "execute_command", command)),
                callTools(toolCall("a1", "acquire_sandbox", { cpu: 32, memoryGb: 256, gpuCount: 1 })),
                callTools(toolCall("c2", "execute_command", command)),
                report("The count table has no sample columns."),
            ],
            { lease },
        );

        expect(presentAt(run.requests(), 1)).toContain("No sandbox is held. Call acquire_sandbox");
        expect(lease.acquired).toEqual([{ cpu: 2, memoryGb: 4 }]);
        expect(commands.map((request) => request.command)).toEqual([[command.command]]);
        expect(lease.released.count).toBeGreaterThan(0);
        expect(run.revoked).toEqual(["data-profile-failed"]);
    }, 30_000);

    it("A refused sandbox does not end the profile", async () => {
        const lease = leaseOverClient(makeFakeSandboxClient(), MACHINE, { held: false, grant: () => ({ kind: "refused", reason: "account_frozen" }) });

        const run = await profile(
            (id) => [callTools(toolCall("a1", "acquire_sandbox", { cpu: 2, memoryGb: 4 })), submit("s1", id, "Counts of two genes."), done],
            {
                lease,
            },
        );

        expect(presentAt(run.requests(), 1)).toContain("The host refused the sandbox: account_frozen.");
        expect(run.end.status).toBe("completed");
        expect(run.revoked).toEqual(["data-profile-completed"]);
    }, 30_000);
});

describe("the submission that the profile records", () => {
    it("records the last accepted submission, not a later one that asks for a repair", async () => {
        const run = await profile((id) => [submit("s1", id, "the accepted profile"), draft("s2", id, "a later draft"), done]);

        expect(run.end.status).toBe("completed");
        expect(summaryAndItems(run.end.result)).toEqual({ summary: "the accepted profile", items: [["group/counts", 1]] });
        expect(run.revoked).toEqual(["data-profile-completed"]);
    }, 30_000);

    it("resolves the last submission as final when none is accepted, and sweeps the unclaimed file", async () => {
        // The run ends with two drafts, thus the salvage asks again, and it gets one more reply with no call.
        const run = await profile((id) => [draft("s1", id, "the first draft"), draft("s2", id, "the last draft"), done, reply([text("no change")])]);

        expect(run.requests()).toHaveLength(4);
        expect(run.end.status).toBe("completed");
        expect(summaryAndItems(run.end.result)).toEqual({ summary: "the last draft", items: [["unclassified", 1]] });
    }, 30_000);

    it("completes the profile when its notes cannot be embedded", async () => {
        const refused = { type: "provider" as const, retryable: false, message: "the embedding backend is down" };

        const run = await profile((id) => [submit("s1", id, "the accepted profile"), done], { embedding: { dimensions: 3, embed: () => errAsync(refused) } });

        expect(run.end.status).toBe("completed");
        expect(summaryAndItems(run.end.result)).toMatchObject({ summary: "the accepted profile" });
    }, 30_000);

    it("fails the profile when the run and its salvage make no submission", async () => {
        const run = await profile(() => [reply([text("The inputs are a count table.")]), reply([text("Still no submission.")])]);

        expect(run.requests()).toHaveLength(2);
        expect(run.end).toMatchObject({ status: "failed", error: "Data profiling failed: agent did not call submit_profile", result: { overview: null } });
        expect(run.revoked).toEqual(["data-profile-failed"]);
    }, 30_000);

    for (const { name, failure, error } of [
        { name: "a refusal", failure: { suspend: false }, error: "the host refused the model request" },
        { name: "a refusal with the suspend flag", failure: { suspend: true }, error: "the host refused the model request" },
        { name: "a refused credential", failure: { suspend: false, credential: true }, error: "the model endpoint refused the credential" },
        { name: "an outage that nothing waits for", failure: { suspend: false, transient: true }, error: "the host refused the model request" },
    ]) {
        it(`fails the profile at ${name} of the host for a model request, with no reason of the host`, async () => {
            const run = await profile(() => [], {
                resolveRequestHeaders: () => errAsync({ reason: "the account of u-1 is closed", ...failure }),
                pauseRetryDelaysMs: [],
            });

            expect(run.end).toMatchObject({ status: "failed", error, result: { overview: null } });
            expect(run.revoked).toEqual(["data-profile-failed"]);
        }, 30_000);
    }

    it("fails the profile with the reason of a report, from the run or from its salvage", async () => {
        const reason = "The archive counts.tar.gz is corrupt: tar stops at an unexpected end of file.";
        const failed = { status: "failed", error: `The profiler reported a problem: ${reason}`, result: { overview: null } };

        const direct = await profile(() => [report(reason)]);
        const salvaged = await profile(() => [reply([text("The files are not readable.")]), report(reason)]);

        expect(direct.requests()).toHaveLength(1);
        expect(direct.end).toMatchObject(failed);
        expect(salvaged.requests()).toHaveLength(2);
        expect(salvaged.end).toMatchObject(failed);
    }, 30_000);
});

describe("the usage records of the profile", () => {
    it("gives each profile its own keys, thus a ledger that upserts on the key keeps the calls of each profile", async () => {
        const records: LlmUsageRecord[] = [];
        const usageRecorder: UsageRecorder = {
            record: (record) => {
                records.push(record);
                return okAsync(undefined);
            },
        };
        // The model of each profile gives the same response ids, thus only the key can tell the calls apart.
        const answer = reply([text("The inputs are a count table.")], "stop", { inputTokens: 10, outputTokens: 2 });

        const first = await profile(() => [answer, answer], { usageRecorder });
        const second = await profile(() => [answer, answer], { usageRecorder });

        const keysOf = ({ indexRootId }: Started): string[] =>
            records.filter(({ scope }) => scope.kind === "index_root" && scope.indexRootId === indexRootId).map((record) => record.recordKey);
        expect(keysOf(first)).toHaveLength(2);
        expect(keysOf(second)).toHaveLength(2);
        expect(new Set([...keysOf(first), ...keysOf(second)]).size).toBe(4);
    }, 30_000);
});

describe("the recovery of a profile", () => {
    const files = { "table.parquet": PARQUET, ...ONE_TABLE };

    it("skips the Parquet readout in the host after a stop during the readouts, and reads the other headers again", async () => {
        const run = await profile(stop, { files });
        expect(run.firstMessage()).toContain("columns=gene, score, rank");
        run.script(stop());

        await recoverBefore(run, "profile-header-result");

        expect(run.firstMessage()).toContain("readout skipped after a restart: acquire a sandbox to read this file");
        expect(run.firstMessage()).not.toContain("columns=gene, score, rank");
        expect(run.firstMessage()).toContain("columns=gene, count");
    }, 30_000);

    it("gives the profiler the same first message when the readouts ended before the stop", async () => {
        const run = await profile(stop, { files });
        const first = run.firstMessage();
        run.script(stop());

        await recoverBefore(run, "data-profiler.model");

        expect(first).toContain("columns=gene, score, rank");
        expect(run.firstMessage()).toBe(first);
    }, 30_000);

    it("gives the facts no recorded header of a file that changed before the recovery", async () => {
        const run = await profile(stop);
        expect(JSON.stringify(run.end.result)).toContain("gene, count");
        await writeFile(join(root, run.indexRootId, "files", "counts.csv"), "other\n1\n");
        run.script(stop());

        const recovered = await recoverBefore(run, "index-root-profile.facts");

        expect(JSON.stringify(recovered.result)).not.toContain("gene, count");
    }, 30_000);

    it("reads no Parquet header again for the facts after a stop during the save of the facts", async () => {
        const run = await profile(stop, { files });
        const columnsOf = async (): Promise<unknown[]> =>
            (
                await rig.pool.query<{ path: string; columns: string[] | null }>(
                    "SELECT path, columns FROM cortex_listed_files WHERE index_root_id = $1 ORDER BY path",
                    [run.indexRootId],
                )
            ).rows;
        const read = [
            { path: "counts.csv", columns: ["gene", "count"] },
            { path: "table.parquet", columns: ["gene", "score", "rank"] },
        ];
        expect(await columnsOf()).toEqual(read);
        await rig.pool.query("UPDATE cortex_listed_files SET columns = NULL WHERE index_root_id = $1", [run.indexRootId]);
        run.script(stop());

        await recoverBefore(run, "index-root-profile.facts");

        expect(await columnsOf()).toEqual([presentAt(read, 0), { path: "table.parquet", columns: null }]);
    }, 30_000);

    it("reads no Parquet header again for the notes after a stop during that read", async () => {
        const table = { "table.parquet": PARQUET };
        const run = await profile((id) => [submit("s1", id, "the accepted profile", "table.parquet"), done], { files: table });
        const headerOf = async (): Promise<unknown[]> =>
            (await rig.pool.query<{ header_columns: string[] | null }>("SELECT header_columns FROM cortex_group_notes WHERE owner_id = $1", [run.indexRootId]))
                .rows;
        expect(await headerOf()).toEqual([{ header_columns: ["gene", "score", "rank"] }]);

        // The stop comes after the mark and before the end of the attempt.
        const recovered = await recoverBefore(run, "index-root-profile.settle");

        expect(recovered).toMatchObject({ status: "completed" });
        expect(await headerOf()).toEqual([{ header_columns: null }]);
        // Not a success, thus the next attempt reads the header again, with no model.
        const { rows } = await rig.pool.query("SELECT attempt_failures, attempt_error FROM cortex_index_root_profiles WHERE index_root_id = $1", [
            run.indexRootId,
        ]);
        expect(rows).toEqual([{ attempt_failures: 1, attempt_error: null }]);
    }, 30_000);

    it("continues a profile that an earlier release started, whose model began with no save of the facts", async () => {
        const run = await profile(stop);
        // The rows of a release that knows neither the step of the facts nor its patch.
        const { rows } = await rig.pool.query<{ function_id: number }>(
            `DELETE FROM dbos.operation_outputs
             WHERE workflow_uuid = $1 AND (function_name = 'index-root-profile.facts' OR function_name LIKE '%profile-facts-first') RETURNING function_id`,
            [run.workflowId],
        );
        const last = Math.max(...rows.map((row) => row.function_id));
        for (const shift of [1_000_000, -1_000_000 - rows.length])
            await rig.pool.query("UPDATE dbos.operation_outputs SET function_id = function_id + $2 WHERE workflow_uuid = $1 AND function_id > $3", [
                run.workflowId,
                shift,
                last,
            ]);
        run.script((() => [report("the second look")])());

        const recovered = await recoverBefore(run, "data-profiler.model");

        expect(recovered).toMatchObject({ status: "failed", error: "The profiler reported a problem: the second look" });
    }, 30_000);

    it("records the same profile after a stop that follows the accepted submit, with no second submit", async () => {
        const run = await profile((id) => [submit("s1", id, "the accepted profile"), done]);
        const steps = (await DBOS.listWorkflowSteps(run.workflowId)) ?? [];
        const afterSubmit = steps.findIndex((step) => step.name === "submit_profile.s1") + 1;
        run.script([done]);

        expect((await claimIndexRootProfile(rig.pool, run.indexRootId, run.workflowId))._unsafeUnwrap()).toEqual({ kind: "claimed", deadWorkflowId: null });
        await DBOS.rewindWorkflow(run.workflowId, { startStep: presentAt(steps, afterSubmit).functionID });
        const recovered = await run.ended();

        expect(run.requests()).toHaveLength(1);
        expect(recovered.status).toBe("completed");
        expect(summaryAndItems(recovered.result)).toEqual(summaryAndItems(run.end.result));
        expect(summaryAndItems(recovered.result)).toEqual({ summary: "the accepted profile", items: [["group/counts", 1]] });
    }, 30_000);

    it("ends the same way after a stop between the commit of the end and the record of its step", async () => {
        const run = await profile((id) => [submit("s1", id, "the accepted profile"), done]);
        const steps = (await DBOS.listWorkflowSteps(run.workflowId)) ?? [];
        run.script([]);

        await DBOS.rewindWorkflow(run.workflowId, { startStep: presentFind(steps, (step) => step.name === "index-root-profile.settle", "the end").functionID });
        const recovered = await run.ended();

        expect(run.requests()).toEqual([]);
        expect(recovered).toEqual(run.end);
        expect(run.revoked).toEqual(["data-profile-completed", "data-profile-completed"]);
    }, 30_000);

    it("starts one next attempt, and keeps its session, after a stop between the commit of an end with a request and the record of its step", async () => {
        const entered = Promise.withResolvers<null>();
        const opened = Promise.withResolvers<null>();
        const run = await start((id) => [
            async () => {
                entered.resolve(null);
                await opened.promise;
                return submit("s1", id, "the accepted profile");
            },
            done,
        ]);
        await entered.promise;
        expect((await claimIndexRootProfile(rig.pool, run.indexRootId, "a-later-trigger"))._unsafeUnwrap()).toEqual({ kind: "requested" });
        opened.resolve(null);
        await run.ended();
        const next = nextIndexRootProfileWorkflowId(run.indexRootId, run.workflowId);
        await DBOS.retrieveWorkflow(next).getResult();
        const end = await run.row();
        expect(end).toMatchObject({ status: "completed", workflowId: next, requested: false });
        expect(run.revoked).toEqual(["data-profile-completed"]);

        const steps = (await DBOS.listWorkflowSteps(run.workflowId)) ?? [];
        await DBOS.rewindWorkflow(run.workflowId, { startStep: presentFind(steps, (step) => step.name === "index-root-profile.settle", "the end").functionID });
        expect(await run.ended()).toEqual(end);

        expect(run.revoked).toEqual(["data-profile-completed"]);
        const attempts = await DBOS.listWorkflows({ workflow_id_prefix: `indexrootprofile:${run.indexRootId}:` });
        expect(attempts.map((attempt) => attempt.workflowID)).toEqual([next]);
    }, 30_000);
});

async function retryingPause({ indexRootId, workflowId }: Started): Promise<PauseRecord> {
    const deadline = Date.now() + 15_000;
    for (;;) {
        const [row] = (await queryPausesOfWork(rig.pool, { indexRootId }, workflowId))._unsafeUnwrap();
        if (row !== undefined) return row;
        if (Date.now() > deadline) throw new Error(`timed out: the pause of ${workflowId}`);
        await sleep(25);
    }
}

describe("the pause and the cancel of a profile", () => {
    it("An outage of the model: waits in place with its row running, and sends the same request again", async () => {
        const outage = new APICallError({
            message: "overloaded",
            url: "https://model.test/v1/messages",
            requestBodyValues: {},
            statusCode: 529,
            isRetryable: true,
        });
        const run = await start((id) => [{ fail: outage }, submit("s1", id, "the profile after the outage"), done]);

        expect(await retryingPause(run)).toMatchObject({
            workKind: "profile",
            waiter: { kind: "profile" },
            indexRootId: run.indexRootId,
            state: "retrying",
            cause: { kind: "outage" },
        });
        expect((await run.row()).status).toBe("running");
        expect(run.revoked).toEqual([]);

        const end = await run.ended();
        expect(end.status).toBe("completed");
        expect(presentAt(run.requests(), 1)).toBe(presentAt(run.requests(), 0));
        expect(run.revoked).toEqual(["data-profile-completed"]);
    }, 30_000);

    it("A cancel of the workflow: the body revokes its session and writes no end, thus the row reads as failed with no result", async () => {
        const entered = Promise.withResolvers<null>();
        const opened = Promise.withResolvers<null>();
        const run = await start((id) => [
            async () => {
                entered.resolve(null);
                await opened.promise;
                return submit("s1", id, "a late profile");
            },
        ]);
        await entered.promise;

        await DBOS.cancelWorkflow(run.workflowId);
        opened.resolve(null);

        await expect(DBOS.retrieveWorkflow(run.workflowId).getResult()).rejects.toThrow("was cancelled");
        const deadline = Date.now() + 15_000;
        while (run.revoked.length === 0 && Date.now() < deadline) await sleep(25);
        expect(run.revoked).toEqual(["data-profile-stopped"]);
        expect(await run.row()).toMatchObject({ status: "failed", workflowId: run.workflowId, result: { overview: null }, completedAt: null });
    }, 30_000);
});
