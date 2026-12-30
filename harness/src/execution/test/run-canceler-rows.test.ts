/**
 * The transaction in which the canceler ends a run, its open steps, and their facts (run-cancellation and provenance-recorder
 * specs), against a real database. The engine cancel is a fake, because `run-facts.test.ts` drives the real one.
 */

import { afterEach, beforeEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import { randomUUID } from "node:crypto";

import { DBOS } from "@dbos-inc/dbos-sdk";
import { okAsync } from "neverthrow";
import { Pool } from "pg";

import { setupDbosForTests, type DbosTestRig } from "../../__tests__/setup/dbos.js";
import { createCapturingLogger, silentLogger } from "../../__tests__/setup/logger.js";
import { captureMetrics, type MetricsCapture } from "../../__tests__/setup/metrics.js";
import { asKept, keepingRecorder, keptFacts } from "../../__tests__/setup/prov-facts.js";
import { NO_WORKFLOWS } from "../../__tests__/setup/workflow-purger.js";
import { makeLocalAuth } from "../../auth/local-auth-context.js";
import { createLocalRunAuthorizer } from "../../auth/local-run-authorizer.js";
import type { AgentSession, RunSession } from "../../auth/types.js";
import { createNoopRunCharge } from "../../billing/noop-run-charge.js";
import { withTransaction } from "../../lib/db-result.js";
import { unwrapOrThrow } from "../../lib/result.js";
import { createAnalysisPurge } from "../../state/purge-analysis.js";
import { insertRun, lockRun, queryRun, updateRunStatus } from "../../state/runs.js";
import { insertStepExecution, queryStepsByRun, seedStepExecutions, updateStepExecution } from "../../state/step-executions.js";
import { begin, blockedBehind } from "../../state/test/__fixtures__/locks.js";
import { createRunCanceler, EXTERNAL_CANCEL_REASON, type RunCancelerDeps } from "../run-canceler.js";
import { finishRunEnd, runEndFacts } from "../run-facts.js";

setDefaultTimeout(60_000);

// An engine that an earlier test file launched refuses a registration. A plain shutdown keeps the workflows that are
// registered, and `beforeEach` launches the engine again.
if (DBOS.isInitialized()) await DBOS.shutdown();

/** The workflow of a retry. The canceler reads its input only. */
const retry = DBOS.registerWorkflow((_input: { readonly runSession: RunSession }): Promise<void> => Promise.resolve(), { name: "run-canceler-rows-retry" });

const analysisId = randomUUID();
const session: AgentSession = {
    identity: { user: "u-1", org: "org-1" },
    scope: { kind: "analysis", analysisId, projectId: "p1" },
    provenance: { agentId: "cancel-route", callPath: [] },
    auth: makeLocalAuth(),
};

let rig: DbosTestRig;
let capture: MetricsCapture;
beforeEach(async () => {
    rig = await setupDbosForTests("run_canceler_rows");
    capture = captureMetrics();
});
afterEach(async () => {
    await capture.dispose();
    await rig.drop();
});

/** A run with the running step `cut` and the pending step `waiting`, and a canceler that records the acts of the end at the host. */
async function runningRun(
    over: {
        readonly userId?: string | null;
        readonly pool?: Pool;
        readonly beforeTheEnd?: (runId: string) => Promise<void>;
        readonly cancelWorkflows?: () => Promise<void>;
    } = {},
) {
    const runId = randomUUID();
    const { userId = "u-1", pool = rig.pool, beforeTheEnd, cancelWorkflows = () => Promise.resolve() } = over;
    (await insertRun(rig.pool, { runId, analysisId, workflowName: "executeAnalysis", mandateId: "mandate-1", userId }))._unsafeUnwrap();
    const step = { runId, analysisId, wave: 0, agentId: "analyst" };
    (await seedStepExecutions(rig.pool, [{ ...step, stepId: "waiting" }]))._unsafeUnwrap();
    (await insertStepExecution(rig.pool, { ...step, stepId: "cut", childWorkflowId: `${runId}-0` }))._unsafeUnwrap();

    const acts: string[] = [];
    const act = (name: string) => () => {
        acts.push(name);
        return okAsync(undefined);
    };
    const logger = createCapturingLogger();
    const deps: RunCancelerDeps = {
        pool,
        logger,
        runCharge: { ...createNoopRunCharge(), close: act("close") },
        runAuthorizer: { ...createLocalRunAuthorizer(), revokeByMandateId: act("revoke") },
        provenance: { emitRunEvent: ({ type }) => acts.push(type) },
        provRecorder: keepingRecorder(rig.pool),
        cancelWorkflows,
        readRecordedRunEnd: async () => {
            await beforeTheEnd?.(runId);
            return null;
        },
    };
    return { runId, acts, logger, canceler: createRunCanceler(deps) };
}

async function statusesOf(runId: string): Promise<Record<string, string | undefined>> {
    const run = (await queryRun(rig.pool, runId))._unsafeUnwrap();
    const steps = (await queryStepsByRun(rig.pool, runId))._unsafeUnwrap();
    const statuses: Record<string, string | undefined> = { run: run?.status };
    for (const { stepId, status } of steps) statuses[stepId] = status;
    return statuses;
}

const outcomes = async (): Promise<{ runs: unknown; steps: unknown }> => ({
    runs: await capture.sums("cortex.run.completed"),
    steps: await capture.sums("cortex.step.completed"),
});
const RUN_CANCELED = [[{ workflow: "analysis", status: "canceled" }, 1]];
const STEP_CANCELED = [[{ agent_id: "analyst", status: "canceled" }, 1]];

/** The database refuses the first statement of this kind, with an error that a later try can pass. A sequence keeps its value after a rollback. */
async function refuseFirst(statement: string): Promise<void> {
    await rig.pool.query(`
        CREATE SEQUENCE statements;
        CREATE FUNCTION refuse_first() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
            IF nextval('statements') = 1 THEN RAISE EXCEPTION 'the database refuses' USING ERRCODE = '55P03'; END IF;
            RETURN NULL;
        END $$;
        CREATE TRIGGER refuse_first BEFORE ${statement} FOR EACH STATEMENT EXECUTE FUNCTION refuse_first()`);
}

const expectedFacts = async (runId: string) => asKept((await runEndFacts(rig.pool, runId, silentLogger))._unsafeUnwrap());

describe("a cancel whose transaction fails", () => {
    it.each([
        ["the end of the steps (scenario: A failed step write keeps the run active)", "UPDATE ON cortex_step_executions"],
        ["the facts (scenario: The facts are not kept)", "INSERT ON cortex_prov_events"],
    ])("leaves the run and its steps open when the database refuses %s, and a second cancel ends them", async (_what, statement) => {
        const { runId, acts, canceler } = await runningRun();
        await refuseFirst(statement);

        const first = await canceler.cancel(runId, session);

        expect(await statusesOf(runId)).toEqual({ run: "running", cut: "running", waiting: "pending" });
        expect(first).toMatchObject({ outcome: "canceled", finalStatus: "running", converged: { steps: false, charge: false, mandate: false } });
        expect(acts).toEqual([]);
        expect(await keptFacts(rig.pool, analysisId)).toEqual([]);
        expect(await outcomes()).toEqual({ runs: [], steps: [] });

        const second = await canceler.cancel(runId, session);

        expect(await statusesOf(runId)).toEqual({ run: "canceled", cut: "canceled", waiting: "skipped" });
        expect(second).toMatchObject({ finalStatus: "canceled", converged: { steps: true, charge: true, mandate: true } });
        expect(acts).toEqual(["step_completed", "run_completed", "close", "revoke"]);
        expect(await keptFacts(rig.pool, analysisId)).toEqual(await expectedFacts(runId));
        expect(await outcomes()).toEqual({ runs: RUN_CANCELED, steps: STEP_CANCELED });
    });
});

describe("a cancel at the same time as another writer", () => {
    it("counts no outcome for a step that ended itself after the read of the canceler (scenario: A step that settled first keeps its status)", async () => {
        let changed: boolean | undefined;
        const { runId, canceler } = await runningRun({
            beforeTheEnd: async (id) => {
                changed = (await updateStepExecution(rig.pool, id, "cut", { status: "completed", durationMs: 7 }))._unsafeUnwrap();
            },
        });

        const { finalStatus } = await canceler.cancel(runId, session);

        expect(changed).toBe(true);
        expect(finalStatus).toBe("canceled");
        expect(await statusesOf(runId)).toEqual({ run: "canceled", cut: "completed", waiting: "skipped" });
        expect(await outcomes()).toEqual({ runs: RUN_CANCELED, steps: [] });
        expect(await keptFacts(rig.pool, analysisId)).toEqual(await expectedFacts(runId));
    });

    it("gives one end of the run and of its step for two cancels at one time", async () => {
        const both = Promise.withResolvers<undefined>();
        let readers = 0;
        const { runId, acts, canceler } = await runningRun({
            beforeTheEnd: async () => {
                if (++readers === 2) both.resolve(undefined);
                await both.promise;
            },
        });

        const results = await Promise.all([canceler.cancel(runId, session), canceler.cancel(runId, session)]);

        expect(results.map(({ finalStatus }) => finalStatus)).toEqual(["canceled", "canceled"]);
        expect(acts.filter((act) => act !== "step_completed")).toEqual(["run_completed", "close", "revoke"]);
        expect(await outcomes()).toEqual({ runs: RUN_CANCELED, steps: STEP_CANCELED });
        expect(await keptFacts(rig.pool, analysisId)).toEqual(await expectedFacts(runId));
    });
});

describe("a cancel on a host whose transactions are REPEATABLE READ", () => {
    it("waits for the last write of a step, keeps its status, and ends the run (scenario: A step that settled first keeps its status)", async () => {
        const { options } = rig.pool;
        const pool = new Pool({
            ...options,
            // `pg` hides the password from a spread.
            password: options.password,
            options: `${options.options ?? ""} -c default_transaction_isolation=repeatable\\ read`,
        });
        const { runId, logger, canceler } = await runningRun({ pool });
        const { client, pid } = await begin(rig.pool);
        try {
            expect((await updateStepExecution(client, runId, "cut", { status: "completed", durationMs: 7 }))._unsafeUnwrap()).toBe(true);
            const canceled = canceler.cancel(runId, session);
            await blockedBehind(rig.pool, pid, 1);
            await client.query("COMMIT");

            expect((await canceled).finalStatus).toBe("canceled");
            expect(await statusesOf(runId)).toEqual({ run: "canceled", cut: "completed", waiting: "skipped" });
            expect(await keptFacts(rig.pool, analysisId)).toEqual(await expectedFacts(runId));
            expect(logger.records.filter(({ level }) => level === "error")).toEqual([]);
        } finally {
            client.release(true);
            await pool.end();
        }
    });
});

describe("a cancel at the same time as the purge of its analysis", () => {
    it.each([["purge", "cancel"] as const, ["cancel", "purge"] as const])(
        "ends with no deadlock when the %s comes first and the %s second",
        async (one, other) => {
            const { runId, logger, canceler } = await runningRun();
            const start = {
                purge: () =>
                    createAnalysisPurge({ pool: rig.pool, workflows: NO_WORKFLOWS })
                        .purgeAnalysis(analysisId)
                        .match(
                            () => "purged",
                            (error) => error,
                        ),
                cancel: async () => (await canceler.cancel(runId, session)).finalStatus,
            };
            const { client, pid } = await begin(rig.pool);
            try {
                // The first one stops at this step, and it has each lock that it takes before the steps.
                await client.query("SELECT 1 FROM cortex_step_executions WHERE step_id = 'cut' FOR UPDATE");
                const first = start[one]();
                await blockedBehind(rig.pool, pid, 1);
                const second = start[other]();
                await blockedBehind(rig.pool, pid, 2);
                await client.query("COMMIT");

                expect(new Set(await Promise.all([first, second]))).toEqual(new Set(["purged", "canceled"]));
                expect(logger.records.filter(({ level }) => level === "error")).toEqual([]);
                expect(await statusesOf(runId)).toEqual({ run: undefined });
            } finally {
                client.release(true);
            }
        },
    );
});

describe("a cancel of a run whose row names no person", () => {
    it("keeps a gap for the start, and the end (scenario: A run that names no person)", async () => {
        const { runId, canceler } = await runningRun({ userId: null });

        await canceler.cancel(runId, session);

        const kept = await keptFacts(rig.pool, analysisId);
        expect(kept.map(({ gap }) => gap)).toEqual(["no-person", null, null, null]);
        expect([kept.at(0)?.eventId, kept.at(-1)?.eventId]).toEqual([`run:${runId}/started`, `run:${runId}/end:external`]);
        const [, ...afterStart] = (await runEndFacts(rig.pool, runId, silentLogger))._unsafeUnwrap();
        expect(kept.slice(1)).toEqual(asKept(afterStart));
    });
});

describe("the end of a paused run that the launch of its retry ended", () => {
    it("does each other act one time after a try that failed, and changes no row and no fact (scenario: The end of a retried run fails one time)", async () => {
        let tries = 0;
        const { runId, acts, canceler } = await runningRun({
            cancelWorkflows: () => (tries++ === 0 ? Promise.reject(new Error("the engine is away")) : Promise.resolve()),
        });
        unwrapOrThrow(
            await withTransaction(rig.pool, "test.launchOfRetry", (client) =>
                lockRun(client, { runId, analysisId })
                    .andThen(() => updateRunStatus(client, runId, "canceled", EXTERNAL_CANCEL_REASON))
                    .andThen(() =>
                        finishRunEnd({ recorder: keepingRecorder(rig.pool), logger: silentLogger }, client, runId, { reason: EXTERNAL_CANCEL_REASON }),
                    ),
            ),
        );
        const ended = { statuses: await statusesOf(runId), facts: await keptFacts(rig.pool, analysisId) };
        expect(ended).toEqual({ statuses: { run: "canceled", cut: "canceled", waiting: "skipped" }, facts: await expectedFacts(runId) });
        const retryId = randomUUID();
        const runSession: RunSession = { ...session, scope: { kind: "analysis", analysisId, projectId: "p1" }, runFrame: { runId: retryId } };
        await (await DBOS.startWorkflow(retry, { workflowID: retryId })({ runSession })).getResult();

        await expect(canceler.endRetriedRun(runId, retryId)).rejects.toThrow("the engine is away");

        expect(acts).toEqual([]);
        expect(await outcomes()).toEqual({ runs: [], steps: [] });

        await canceler.endRetriedRun(runId, retryId);

        expect(acts).toEqual(["step_completed", "run_completed", "close", "revoke"]);
        expect(await outcomes()).toEqual({ runs: RUN_CANCELED, steps: STEP_CANCELED });
        expect({ statuses: await statusesOf(runId), facts: await keptFacts(rig.pool, analysisId) }).toEqual(ended);
    });
});
