/**
 * The body of the data profile, driven outside a workflow: a refused spawn
 * (data-profile-init spec), where the body cannot wait in a pause, the keys
 * of its usage records (llm-usage-accounting spec), and the submission that
 * the profile records.
 */

import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DBOS, Error as DBOSErrors } from "@dbos-inc/dbos-sdk";
import { errAsync, okAsync } from "neverthrow";
import type { QueryConfig, QueryResultRow } from "pg";
import { z } from "zod";

import { makeFakeSandboxClient } from "../../agents/sandbox/__fixtures__/deps.js";
import { makeLocalAuth } from "../../auth/local-auth-context.js";
import { createInMemoryCatalog, testCatalogServices } from "../../catalog/memory.js";
import type { RunSession } from "../../auth/types.js";
import type { Connectable } from "../../lib/db-result.js";
import type { Querier } from "../../state/db.js";
import type { LlmUsageRecord } from "../../billing/usage-recorder.js";
import { silentLogger } from "../../__tests__/setup/logger.js";
import { parseJsonAs } from "../../lib/parse-json.js";
import { parseUnknownRecord } from "../../lib/unknown-containers.js";
import { unusedChatProvider } from "../../providers/__fixtures__/chat-provider.js";
import { runAuthorizerOf, workspaceOf } from "./__fixtures__/profile-deps.js";
import { fakeLeases, leaseOverClient } from "../../sandbox/__fixtures__/leases.js";
import type { BoundLease } from "../../sandbox/leases.js";
import type { SandboxRef } from "../../sandbox/types.js";
import { callTools, reply, scriptedModel, text, toolCall, type ScriptStep } from "../../testing.js";
import { runDataProfileBody, type DataProfileDeps } from "../data-profile.js";
import { presentAt } from "../../lib/present.js";

const ANALYSIS_ID = "an-profile";
const OTHER_ANALYSIS_ID = "an-profile-other";

const INPUT_PATH = "data/inputs/f1/counts.csv";

const inputSummary = { count: 1, totalBytes: 30, signature: { count: 1, digest: "d1" } };

let root: string;
beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "harness-profile-body-"));
    for (const analysisId of [ANALYSIS_ID, OTHER_ANALYSIS_ID]) {
        const inputDir = join(root, analysisId, "data", "inputs", "f1");
        await mkdir(inputDir, { recursive: true });
        await writeFile(join(inputDir, "counts.csv"), "gene,count\nTP53,7\nBRCA1,3\n");
    }
});
afterEach(async () => {
    await rm(root, { recursive: true, force: true });
});

function statementPool(): { pool: Querier & Connectable; statements: Array<{ text: string; values: readonly unknown[] }> } {
    const statements: Array<{ text: string; values: readonly unknown[] }> = [];
    const recording: Querier = {
        // oxlint-disable-next-line typescript/no-unnecessary-type-parameters -- R is caller-bound, the same as the `query` of `Querier`.
        query: <R extends QueryResultRow>(textOrConfig: string | QueryConfig, values?: unknown[]) => {
            const text = typeof textOrConfig === "string" ? textOrConfig : textOrConfig.text;
            const configValues = typeof textOrConfig === "string" ? undefined : textOrConfig.values;
            statements.push({ text, values: configValues ?? values ?? [] });
            // The replace of the profile rows reads only the fields `generation` and `records` of the one row of its start statement.
            if (text.includes("nextval('cortex_file_index_generation')"))
                return Promise.resolve({
                    rows: z.array(z.custom<R>((row) => parseUnknownRecord(row) !== undefined)).parse([{ generation: "1", records: 1 }]),
                    rowCount: 1,
                });
            return Promise.resolve({ rows: [], rowCount: 0 });
        },
    };
    const pool = { ...recording, connect: () => Promise.resolve({ ...recording, release: () => undefined }) };
    return { pool, statements };
}

function runSession(analysisId = ANALYSIS_ID): RunSession {
    return {
        identity: { user: "u-1", org: "org-1" },
        scope: { kind: "analysis", analysisId, projectId: "p1" },
        provenance: { agentId: "data-profiler", callPath: ["data-profiler"] },
        runFrame: { runId: "data-profile", stepId: "profile" },
        auth: makeLocalAuth(),
    };
}

const MACHINE: SandboxRef = { sandboxId: "sb-test", host: "127.0.0.1", port: 8765, backend: "docker" };

function deps(pool: Querier & Connectable, lease: BoundLease, revoked: string[]): DataProfileDeps {
    return {
        logger: silentLogger,
        provider: unusedChatProvider(),
        pool,
        leases: fakeLeases(lease),
        ...workspaceOf(root),
        model: "test-model",
        runAuthorizer: runAuthorizerOf(revoked),
        services: testCatalogServices(createInMemoryCatalog()),
        embedding: { dimensions: 3, embed: (texts) => okAsync(texts.map(() => [0, 0, 0])) },
    };
}

/** A write of the status of the analysis, not of `data_profile_status`. */
function writesAnalysisStatus(text: string): boolean {
    return ["SET status", ", status ="].some((write) => text.includes(write));
}

describe("the data profile — a refused lease", () => {
    const acquire = callTools(toolCall("a1", "acquire_sandbox", { cpu: 2, memoryGb: 4 }));

    it("gives the agent the reason of the host, and the profile completes from what the host read", async () => {
        const { pool, statements } = statementPool();
        const revoked: string[] = [];
        const refusing = leaseOverClient(makeFakeSandboxClient(), MACHINE, { grant: () => ({ kind: "refused", reason: "account_frozen" }) });
        const submission = {
            notes: [{ target: { kind: "file", path: INPUT_PATH }, description: "The count table.", kind: "count-matrix" }],
            summary: "Counts of two genes.",
            organism: null,
            varies: [],
        };
        const { provider, calls } = scriptedModel([acquire, callTools(toolCall("s1", "submit_profile", submission)), reply([text("done")])]);

        await runDataProfileBody({ analysisId: ANALYSIS_ID, runSession: runSession(), inputSummary }, { ...deps(pool, refusing, revoked), provider });

        expect(JSON.stringify(calls[1]?.prompt)).toContain("The host refused the sandbox: account_frozen.");
        expect(statements.filter((q) => q.text.includes("data_profile_status = 'completed'"))).toHaveLength(1);
        expect(revoked).toEqual(["data-profile-completed"]);
        expect(statements.some((q) => q.text.includes("INSERT INTO cortex_paused_work"))).toBe(false);
        expect(statements.some((q) => writesAnalysisStatus(q.text))).toBe(false);
    });

    it("passes a cancel from DBOS through with no change, revokes the mandate, and runs no failure path", async () => {
        const { pool, statements } = statementPool();
        const revoked: string[] = [];
        const cancel = new DBOSErrors.DBOSWorkflowCancelledError("wf-profile");
        const cancelled = leaseOverClient(makeFakeSandboxClient(), MACHINE, {
            grant: () => {
                throw cancel;
            },
        });

        const profileDeps = { ...deps(pool, cancelled, revoked), provider: scriptedModel([acquire]).provider };
        const outcome = await runDataProfileBody({ analysisId: ANALYSIS_ID, runSession: runSession(), inputSummary }, profileDeps).then(
            () => "completed",
            (thrown: unknown) => thrown,
        );

        expect(outcome).toBe(cancel);
        expect(statements.some((q) => q.text.includes("data_profile_status = 'failed'"))).toBe(false);
        expect(revoked).toEqual(["data-profile-stopped"]);
    });
});

describe("the data profile — the keys of its usage records", () => {
    it("gives each profile its own keys, thus a ledger that upserts on the key keeps the calls of each profile", async () => {
        const { pool } = statementPool();
        const records: LlmUsageRecord[] = [];

        for (const analysisId of [ANALYSIS_ID, OTHER_ANALYSIS_ID]) {
            // A model of its own for each profile gives each profile the same response ids, thus only the key can tell the calls apart.
            const answer = reply([text("The inputs are a count table.")], "stop", { inputTokens: 10, outputTokens: 2 });
            const { provider } = scriptedModel([answer, answer]);
            await runDataProfileBody(
                { analysisId, runSession: runSession(analysisId), inputSummary },
                {
                    ...deps(pool, leaseOverClient(makeFakeSandboxClient(), MACHINE), []),
                    provider,
                    usageRecorder: {
                        record: (record) => {
                            records.push(record);
                            return okAsync(undefined);
                        },
                    },
                },
            );
        }

        const keysOf = (analysisId: string): string[] =>
            records.filter((record) => record.scope.kind === "analysis" && record.scope.analysisId === analysisId).map((record) => record.recordKey);
        expect(keysOf(ANALYSIS_ID).length).toBeGreaterThan(0);
        expect(keysOf(OTHER_ANALYSIS_ID).length).toBeGreaterThan(0);
        expect(keysOf(OTHER_ANALYSIS_ID).filter((key) => keysOf(ANALYSIS_ID).includes(key))).toEqual([]);
    });
});

describe("the data profile — the submission that it records", () => {
    function submission(summary: string, path: string): Record<string, unknown> {
        const notes = [
            { target: { kind: "group", name: "counts", members: [{ kind: "paths", paths: [path] }] }, description: "The count table.", kind: "count-matrix" },
        ];
        return { notes, summary, organism: null, varies: [] };
    }

    /** Claims the one kept file, thus the submit accepts it. */
    const claimsTheFile = (summary: string): Record<string, unknown> => submission(summary, INPUT_PATH);
    /** Names a path that no file has, thus the submit asks for a repair, and the kept file stays unclaimed. */
    const claimsNothing = (summary: string): Record<string, unknown> => submission(summary, "data/inputs/f1/missing.csv");

    const submit = (id: string, input: Record<string, unknown>): ScriptStep => callTools(toolCall(id, "submit_profile", input));

    const CompletedProfileSchema = z.object({
        overview: z.object({ summary: z.string() }),
        items: z.array(z.object({ id: z.string(), facts: z.object({ members: z.number() }) })),
    });

    /** The profile that the completed row holds. */
    function completedProfile(statements: ReadonlyArray<{ text: string; values: readonly unknown[] }>): z.infer<typeof CompletedProfileSchema> {
        const completed = statements.filter((q) => q.text.includes("data_profile_status = 'completed'"));
        expect(completed).toHaveLength(1);
        const record = presentAt(completed, 0).values[1];
        if (typeof record !== "string") throw new Error("the completed row holds no profile");
        return parseJsonAs(record, CompletedProfileSchema);
    }

    async function profile(
        script: readonly ScriptStep[],
        embedding?: DataProfileDeps["embedding"],
    ): Promise<{ statements: Array<{ text: string; values: readonly unknown[] }>; revoked: string[]; calls: number }> {
        const { pool, statements } = statementPool();
        const revoked: string[] = [];
        const { provider, calls } = scriptedModel(script);
        const base = deps(pool, leaseOverClient(makeFakeSandboxClient(), MACHINE), revoked);
        await runDataProfileBody(
            { analysisId: ANALYSIS_ID, runSession: runSession(), inputSummary },
            { ...base, provider, embedding: embedding ?? base.embedding },
        );
        return { statements, revoked, calls: calls.length };
    }

    it("writes the rows of the recorded profile into the file index under the analysis and its project", async () => {
        const run = await profile([submit("s1", claimsTheFile("the accepted profile")), reply([text("done")])]);

        // The start of the replace records the project of the analysis, and the one page writes the rows under the analysis.
        const starts = run.statements.filter((q) => q.text.includes("nextval('cortex_file_index_generation')"));
        expect(starts.map((q) => q.values)).toEqual([[ANALYSIS_ID, "p1"]]);
        const writes = run.statements.filter((q) => q.text.includes("INSERT INTO cortex_file_index ("));
        expect(writes).toHaveLength(1);
        const [analysisId, rows] = presentAt(writes, 0).values;
        expect(analysisId).toBe(ANALYSIS_ID);
        if (typeof rows !== "string") throw new Error("the write holds no rows");
        expect(parseJsonAs(rows, z.array(z.object({ type: z.string(), entry: z.string() })))).toMatchObject([{ type: "input-group", entry: "group/counts" }]);
    });

    it("completes the profile when its rows cannot be embedded, and writes and deletes no row", async () => {
        const refused = { type: "provider" as const, retryable: false, message: "the embedding backend is down" };
        const run = await profile([submit("s1", claimsTheFile("the accepted profile")), reply([text("done")])], {
            dimensions: 3,
            embed: () => errAsync(refused),
        });

        expect(completedProfile(run.statements)).toMatchObject({ overview: { summary: "the accepted profile" } });
        expect(run.revoked).toEqual(["data-profile-completed"]);
        expect(run.statements.some((q) => q.text.includes("INSERT INTO cortex_file_index ("))).toBe(false);
        expect(run.statements.some((q) => q.text.includes("DELETE FROM cortex_file_index"))).toBe(false);
    });

    it("records the last accepted submission, not a later one that asks for a repair", async () => {
        const run = await profile([submit("s1", claimsTheFile("the accepted profile")), submit("s2", claimsNothing("a later draft")), reply([text("done")])]);

        expect(completedProfile(run.statements)).toMatchObject({
            overview: { summary: "the accepted profile" },
            items: [{ id: "group/counts", facts: { members: 1 } }],
        });
        expect(run.revoked).toEqual(["data-profile-completed"]);
    });

    it("resolves the last submission as final when no submission is accepted, and sweeps the unclaimed file", async () => {
        // The run ends with two drafts and no accepted one, thus the salvage asks again, and it gets a third reply with no call.
        const run = await profile([
            submit("s1", claimsNothing("the first draft")),
            submit("s2", claimsNothing("the last draft")),
            reply([text("done")]),
            reply([text("no change")]),
        ]);

        expect(run.calls).toBe(4);
        expect(completedProfile(run.statements)).toMatchObject({
            overview: { summary: "the last draft" },
            items: [{ id: "unclassified", facts: { members: 1 } }],
        });
    });

    it("fails the profile when the run and its salvage make no submission", async () => {
        const run = await profile([reply([text("The inputs are a count table.")]), reply([text("Still no submission.")])]);

        expect(run.calls).toBe(2);
        const failed = run.statements.filter((q) => q.text.includes("data_profile_status = 'failed'"));
        expect(failed).toHaveLength(1);
        expect(presentAt(failed, 0).values).toContain("Data profiling failed: agent did not call submit_profile");
        expect(run.statements.some((q) => q.text.includes("data_profile_status = 'completed'"))).toBe(false);
        expect(run.revoked).toEqual(["data-profile-failed"]);
    });

    it("fails the profile with the reason of a report, and records no profile", async () => {
        const reason = "The archive counts.tar.gz is corrupt: tar stops at an unexpected end of file.";
        const run = await profile([callTools(toolCall("r1", "report", { reason }))]);

        expect(run.calls).toBe(1);
        const failed = run.statements.filter((q) => q.text.includes("data_profile_status = 'failed'"));
        expect(failed).toHaveLength(1);
        expect(presentAt(failed, 0).values).toContain(`The profiler reported a problem: ${reason}`);
        expect(run.statements.some((q) => q.text.includes("data_profile_status = 'completed'"))).toBe(false);
        expect(run.revoked).toEqual(["data-profile-failed"]);
    });

    it("states the request cap of the profiler in its first message", async () => {
        const { pool } = statementPool();
        const { provider, calls } = scriptedModel([callTools(toolCall("r1", "report", { reason: "stop" }))]);
        await runDataProfileBody(
            { analysisId: ANALYSIS_ID, runSession: runSession(), inputSummary },
            { ...deps(pool, leaseOverClient(makeFakeSandboxClient(), MACHINE), []), provider },
        );

        expect(JSON.stringify(presentAt(calls, 0).prompt[1])).toContain("## Turn budget\\nThis task has 200 model requests.");
    });

    it("lets the salvage end the profile with a report", async () => {
        const reason = "No input file can be read: each one gives a permission error.";
        const run = await profile([reply([text("The files are not readable.")]), callTools(toolCall("r1", "report", { reason }))]);

        expect(run.calls).toBe(2);
        const failed = run.statements.filter((q) => q.text.includes("data_profile_status = 'failed'"));
        expect(presentAt(failed, 0).values).toContain(`The profiler reported a problem: ${reason}`);
    });

    describe("on a recovery", () => {
        const original = { isInWorkflow: DBOS.isInWorkflow.bind(DBOS), runStep: DBOS.runStep.bind(DBOS), patch: DBOS.patch.bind(DBOS) };

        afterEach(() => {
            Reflect.set(DBOS, "isInWorkflow", original.isInWorkflow);
            Reflect.set(DBOS, "runStep", original.runStep);
            Reflect.set(DBOS, "patch", original.patch);
        });

        it("selects the same profile after a crash that follows the accepted submit", async () => {
            // Inside a workflow, the loop runs each model call and each tool call as a step. The fake runs each step inline.
            Reflect.set(
                DBOS,
                "isInWorkflow",
                mock(() => true),
            );
            Reflect.set(
                DBOS,
                "patch",
                mock(() => Promise.resolve(true)),
            );
            const recorded: Array<{ readonly name: string | undefined; readonly value: unknown }> = [];
            Reflect.set(
                DBOS,
                "runStep",
                mock(async (fn: () => Promise<unknown>, config?: { name?: string }) => {
                    const value = await fn();
                    recorded.push({ name: config?.name, value });
                    return value;
                }),
            );
            const first = await profile([submit("s1", claimsTheFile("the accepted profile")), reply([text("done")])]);
            expect(recorded.map((step) => step.name)).toEqual([
                "profile-header-readout",
                "profile-header-result",
                "agent.credential",
                "data-profiler.model",
                "submit_profile.s1",
                "data-profiler.model",
            ]);

            // The crash comes after the checkpoint of the submit, thus the recovery gets the steps up to it from their checkpoints, in order.
            const checkpoints = recorded.slice(0, 5);
            let next = 0;
            Reflect.set(
                DBOS,
                "runStep",
                mock(async (fn: () => Promise<unknown>, config?: { name?: string }) => {
                    const step = checkpoints[next];
                    next += 1;
                    if (step === undefined) return fn();
                    if (step.name !== config?.name)
                        throw new Error(`the recovery reached the step ${config?.name ?? "(unnamed)"} where the record holds ${step.name ?? "(unnamed)"}`);
                    return step.value;
                }),
            );
            // The model gets only the request after the crash: a second copy of the first request would get this reply and no submit.
            const recovered = await profile([reply([text("done")])]);

            expect(recovered.calls).toBe(1);
            expect(completedProfile(recovered.statements)).toEqual(completedProfile(first.statements));
            expect(completedProfile(recovered.statements)).toMatchObject({
                overview: { summary: "the accepted profile" },
                items: [{ id: "group/counts", facts: { members: 1 } }],
            });
        });
    });
});
