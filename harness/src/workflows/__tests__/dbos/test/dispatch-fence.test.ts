/**
 * The dispatch fence of a run, against the real engine.
 *
 * The workflow id of a run is its run id, thus a dispatch that a newer dispatch replaced, or a start that its dispatcher
 * already failed, can still start the one workflow of the run. The production parent (`runExecuteAnalysisBody`) runs
 * with the token of its dispatch in its input, and its first step compares it with the run row.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import { DBOS, type WorkflowHandle } from "@dbos-inc/dbos-sdk";
import { okAsync } from "neverthrow";

import { setupDbosForTests, type DbosTestRig } from "../../../../__tests__/setup/dbos.js";
import { makeLocalAuth } from "../../../../auth/local-auth-context.js";
import { createInMemoryCatalog, testRunSetup } from "../../../../catalog/memory.js";
import { singleCatalog } from "../../../../catalog/owner.js";
import { createPostgresMemory } from "../../../../memory/postgres-memory.js";
import { unusedChatProvider } from "../../../../providers/__fixtures__/chat-provider.js";
import type { Querier } from "../../../../lib/db-result.js";
import {
    failRunDispatch,
    insertRun,
    ORPHANED_RUN_GRACE_MS,
    queryRun,
    queryStepsByRun,
    reconcileOrphanedRuns,
    renewDispatchToken,
    upsertAnalysis,
    upsertPlan,
} from "../../../../state/index.js";
import { insertRetryAttempt, reopenRetryAttemptRun } from "../../../../state/retry-attempts.js";
import { EMPTY_PROJECT_VIEW } from "../../../../workspace/project-view.js";
import { runExecuteAnalysisBody, type ExecuteAnalysisDeps, type ExecuteAnalysisResult } from "../../../execute-analysis.js";

// Reopen the registration window if an earlier test file already launched
// the shared DBOS engine (see "Registration window" in workflow-replay.test.ts).
if (DBOS.isInitialized()) {
    await DBOS.shutdown();
}

const AGENT_ID = "analyst";

/** What the host saw of one run: the charge opens and closes, and the revokes. */
const acts = new Map<string, string[]>();

function actsOf(runId: string): string[] {
    const found = acts.get(runId) ?? [];
    acts.set(runId, found);
    return found;
}

let rig: DbosTestRig;
let workspaceRoot: string;

function deps(runId: string): ExecuteAnalysisDeps {
    const seen = actsOf(runId);
    return {
        catalogs: singleCatalog(createInMemoryCatalog()),
        pool: rig.pool,
        provider: unusedChatProvider(),
        embedding: { dimensions: 3, embed: (texts) => okAsync(texts.map(() => [0, 0, 0])) },
        sandboxStepCallable: () => Promise.reject(new Error("no step starts in this file")),
        resolveWorkspaceRoot: () => Promise.resolve(workspaceRoot),
        resolveProjectView: () => Promise.resolve(EMPTY_PROJECT_VIEW),
        memory: createPostgresMemory({ pool: rig.pool, resolveWorkspaceRoot: () => Promise.resolve(workspaceRoot) }),
        synthesisModel: "test-model",
        runCharge: {
            open: () => {
                seen.push("open");
                return okAsync(undefined);
            },
            close: ({ outcome }) => {
                seen.push(`close:${outcome.kind}`);
                return okAsync(undefined);
            },
        },
        runAuthorizer: {
            authorize() {
                throw new Error("runAuthorizer.authorize not exercised");
            },
            revoke(_runSession, reason) {
                seen.push(`revoke:${reason}`);
                return okAsync(undefined);
            },
            revokeByMandateId({ mandateId }, reason) {
                seen.push(`revoke-mandate:${mandateId}:${reason}`);
                return okAsync(undefined);
            },
            suspend: () => okAsync(undefined),
            renew: () => okAsync(undefined),
        },
    };
}

const parent = DBOS.registerWorkflow(
    async (input: { analysisId: string; planId: string; dispatchToken: string }): Promise<ExecuteAnalysisResult> => {
        const runId = DBOS.workflowID;
        if (runId === undefined) throw new Error("the run has no workflow id");
        return runExecuteAnalysisBody(
            {
                setup: testRunSetup([AGENT_ID]),
                analysisId: input.analysisId,
                planId: input.planId,
                planSummary: "test plan",
                threadId: null,
                steps: [{ id: "step-a", depends_on: [] }],
                planStepById: {},
                agentByStepId: { "step-a": AGENT_ID },
                synthesisEnabled: false,
                runSession: {
                    identity: { user: "u-1", org: "org-1" },
                    scope: { kind: "analysis", analysisId: input.analysisId, projectId: "p1" },
                    provenance: { agentId: "executeAnalysis", callPath: ["executeAnalysis"] },
                    runFrame: { runId },
                    auth: makeLocalAuth(),
                },
                dispatchToken: input.dispatchToken,
            },
            deps(runId),
        );
    },
    { name: "dispatch-fence-execute-analysis" },
);

beforeAll(async () => {
    rig = await setupDbosForTests("dispatch_fence");
    workspaceRoot = await mkdtemp(join(tmpdir(), "cortex-dispatch-fence-"));
    if (!DBOS.isInitialized()) await DBOS.launch();
});

afterAll(async () => {
    await rig.drop();
    await rm(workspaceRoot, { recursive: true, force: true });
});

/** Make the analysis and the run row with the token of the newest dispatch. */
async function reserveRun(
    prefix: string,
    dispatchToken: string,
    mandateId?: string,
    startedAt?: string,
): Promise<{ runId: string; analysisId: string; planId: string }> {
    const runId = rig.nextWorkflowId(`${prefix}-`);
    const analysisId = `a-${runId}`;
    const planId = `pln-${runId.slice(-8)}`;
    (await upsertAnalysis(rig.pool, analysisId, null))._unsafeUnwrap();
    const plan = { title: "Test plan", analytical_narrative: "Run one step", steps: [], created_at: "2026-01-01T00:00:00Z" };
    (await upsertPlan(rig.pool, { planId, analysisId, plan }))._unsafeUnwrap();
    (await insertRun(rig.pool, { runId, analysisId, planId, workflowName: "executeAnalysis", dispatchToken, mandateId, startedAt }))._unsafeUnwrap();
    return { runId, analysisId, planId };
}

describe("the dispatch fence of a run", () => {
    it("a workflow of a replaced dispatch fails the run with no work, and revokes its own mandate and the mandate on the row", async () => {
        const { runId, analysisId, planId } = await reserveRun("fence-superseded", randomUUID(), "mandate-newer");

        const result = await (await DBOS.startWorkflow(parent, { workflowID: runId })({ analysisId, planId, dispatchToken: randomUUID() })).getResult();

        expect(result).toMatchObject({ runId, status: "failed" });
        const row = (await queryRun(rig.pool, runId))._unsafeUnwrap();
        expect(row).toMatchObject({ status: "failed", error: "A newer start of the run replaced this start. Start the run again." });
        expect((await queryStepsByRun(rig.pool, runId))._unsafeUnwrap()).toEqual([]);
        expect(actsOf(runId)).toEqual(["close:error", "revoke:workflow-failed", "revoke-mandate:mandate-newer:dispatch-superseded"]);
    });

    it("a workflow that starts after its dispatcher failed the start does no work, and the run keeps its failure", async () => {
        const dispatchToken = randomUUID();
        const { runId, analysisId, planId } = await reserveRun("fence-ended", dispatchToken);
        expect((await failRunDispatch(rig.pool, { runId, dispatchToken, reason: "workflow start failed" }))._unsafeUnwrap()).toBe(true);

        const result = await (await DBOS.startWorkflow(parent, { workflowID: runId })({ analysisId, planId, dispatchToken })).getResult();

        expect(result).toMatchObject({ runId, status: "failed" });
        const row = (await queryRun(rig.pool, runId))._unsafeUnwrap();
        expect(row).toMatchObject({ status: "failed", error: "workflow start failed" });
        expect((await queryStepsByRun(rig.pool, runId))._unsafeUnwrap()).toEqual([]);
        expect(actsOf(runId)).toEqual(["revoke:dispatch-ended"]);
    });

    it("a workflow with the token of the run passes the fence and opens the charge", async () => {
        const dispatchToken = randomUUID();
        const { runId, analysisId, planId } = await reserveRun("fence-held", dispatchToken);

        await DBOS.startWorkflow(parent, { workflowID: runId })({ analysisId, planId, dispatchToken });

        const deadline = Date.now() + 30_000;
        while (!actsOf(runId).includes("open") && Date.now() < deadline) await sleep(25);
        expect(actsOf(runId)[0]).toBe("open");
        await DBOS.cancelWorkflow(runId);

        expect((await reconcileOrphanedRuns(rig.pool))._unsafeUnwrap()).not.toContain(runId);
        expect((await queryRun(rig.pool, runId))._unsafeUnwrap()).toMatchObject({ status: "running" });
    });
});

/**
 * A dispatch write that one connection holds uncommitted while the workflow of the run starts. The test commits the
 * write when a statement waits on the lock of the holder, or when the workflow opened the charge with no wait. It gives
 * whether a statement waited on the holder.
 */
async function raceWithHeldWrite(runId: string, write: (client: Querier) => Promise<void>, start: () => Promise<unknown>): Promise<boolean> {
    const client = await rig.pool.connect();
    try {
        await client.query("BEGIN");
        const { rows: holder } = await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
        await write(client);
        await start();
        const deadline = Date.now() + 30_000;
        let blocked = false;
        while (!blocked && !actsOf(runId).includes("open") && Date.now() < deadline) {
            const { rows } = await rig.pool.query<{ waiting: number }>(
                "SELECT count(*)::int AS waiting FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))",
                [holder[0]?.pid],
            );
            blocked = (rows[0]?.waiting ?? 0) > 0;
            if (!blocked) await sleep(25);
        }
        await client.query("COMMIT");
        return blocked;
    } finally {
        client.release();
    }
}

describe("a claim that fails", () => {
    it("ends the run with no work when each attempt of the claim fails, thus the boot repair never meets a stranded run", async () => {
        const dispatchToken = randomUUID();
        const { runId, analysisId, planId } = await reserveRun("claim-fails", dispatchToken);
        // The database refuses each claim of this run, as a fault of the database would.
        await rig.pool.query(`CREATE OR REPLACE FUNCTION refuse_claim() RETURNS trigger LANGUAGE plpgsql AS $$
            BEGIN RAISE EXCEPTION 'the claim is refused'; END $$`);
        await rig.pool.query(`CREATE TRIGGER refuse_claim BEFORE UPDATE OF claimed_token ON cortex_runs
            FOR EACH ROW WHEN (NEW.run_id = '${runId}') EXECUTE FUNCTION refuse_claim()`);

        const result = await (await DBOS.startWorkflow(parent, { workflowID: runId })({ analysisId, planId, dispatchToken })).getResult();

        expect(result).toMatchObject({ runId, status: "failed" });
        expect((await queryRun(rig.pool, runId))._unsafeUnwrap()).toMatchObject({
            status: "failed",
            error: "The run could not start, because its row did not answer. Start the run again.",
        });
        expect(actsOf(runId)).not.toContain("open");
    }, 60_000);
});

describe("the dispatch fence against a dispatch write in flight", () => {
    it("a renewal that commits after the start of the workflow ends the run with no work", async () => {
        const staleToken = randomUUID();
        const { runId, analysisId, planId } = await reserveRun("race-renew", staleToken);
        let handle: WorkflowHandle<ExecuteAnalysisResult> | undefined;

        const waited = await raceWithHeldWrite(
            runId,
            async (client) => {
                (await renewDispatchToken(client, { runId, analysisId, planId, userId: null, dispatchToken: randomUUID() }))._unsafeUnwrap();
            },
            async () => {
                handle = await DBOS.startWorkflow(parent, { workflowID: runId })({ analysisId, planId, dispatchToken: staleToken });
            },
        );
        const result = await handle?.getResult();

        expect(waited).toBe(true);
        expect(result).toMatchObject({ runId, status: "failed" });
        expect(actsOf(runId)).not.toContain("open");
        expect((await queryStepsByRun(rig.pool, runId))._unsafeUnwrap()).toEqual([]);
    });

    it("a failed start that commits after the start of the workflow keeps its failure, and the workflow does no work", async () => {
        const dispatchToken = randomUUID();
        const { runId, analysisId, planId } = await reserveRun("race-fail", dispatchToken);
        let handle: WorkflowHandle<ExecuteAnalysisResult> | undefined;

        const waited = await raceWithHeldWrite(
            runId,
            async (client) => {
                expect((await failRunDispatch(client, { runId, dispatchToken, reason: "workflow start failed" }))._unsafeUnwrap()).toBe(true);
            },
            async () => {
                handle = await DBOS.startWorkflow(parent, { workflowID: runId })({ analysisId, planId, dispatchToken });
            },
        );
        await handle?.getResult();

        expect(waited).toBe(true);
        expect(actsOf(runId)).not.toContain("open");
        expect((await queryRun(rig.pool, runId))._unsafeUnwrap()).toMatchObject({ status: "failed", error: "workflow start failed" });
        expect((await queryStepsByRun(rig.pool, runId))._unsafeUnwrap()).toEqual([]);
    });

    /**
     * A stale workflow of a run whose retry a replay reopens: the reopen holds the row lock while the workflow starts. A
     * run that failed first is the start failure of the stale dispatch, which a reopen makes `running` again.
     */
    async function raceWithReopen(
        prefix: string,
        failedFirst: boolean,
    ): Promise<{ runId: string; waited: boolean; result: ExecuteAnalysisResult | undefined }> {
        const staleToken = randomUUID();
        const longAgo = new Date(Date.now() - 2 * ORPHANED_RUN_GRACE_MS).toISOString();
        const { runId, analysisId, planId } = await reserveRun(prefix, staleToken, undefined, longAgo);
        const source = await reserveRun(`${prefix}-source`, randomUUID(), undefined, longAgo);
        (await insertRetryAttempt(rig.pool, retryRequest(analysisId, source.runId), runId))._unsafeUnwrap();
        if (failedFirst) {
            expect((await failRunDispatch(rig.pool, { runId, dispatchToken: staleToken, reason: "workflow start failed" }))._unsafeUnwrap()).toBe(true);
        }
        let handle: WorkflowHandle<ExecuteAnalysisResult> | undefined;
        const waited = await raceWithHeldWrite(
            runId,
            async (client) => {
                const reopened = (
                    await reopenRetryAttemptRun(client, { runId, analysisId, planId, now: Date.now(), dispatchToken: randomUUID() })
                )._unsafeUnwrap();
                expect(reopened.type).toBe("reopened");
            },
            async () => {
                handle = await DBOS.startWorkflow(parent, { workflowID: runId })({ analysisId, planId, dispatchToken: staleToken });
            },
        );
        return { runId, waited, result: await handle?.getResult() };
    }

    it("a reopen of a retry that commits after the start of the workflow ends the run with no work", async () => {
        const { runId, waited, result } = await raceWithReopen("race-reopen", false);

        expect(waited).toBe(true);
        expect(result).toMatchObject({ runId, status: "failed" });
        expect(actsOf(runId)).not.toContain("open");
    }, 60_000);

    it("a reopen of a failed run that commits after the start of the workflow leaves no running run with an ended workflow", async () => {
        const { runId, waited } = await raceWithReopen("race-reopen-failed", true);

        expect(waited).toBe(true);
        expect(actsOf(runId)).not.toContain("open");
        expect((await queryRun(rig.pool, runId))._unsafeUnwrap()?.status).toBe("failed");
    }, 60_000);
});

function retryRequest(analysisId: string, sourceRunId: string): Parameters<typeof insertRetryAttempt>[1] {
    return { attemptId: randomUUID(), userId: "u-1", orgId: "org-1", analysisId, projectId: "p1", sourceRunId, requestedThreadId: null };
}
