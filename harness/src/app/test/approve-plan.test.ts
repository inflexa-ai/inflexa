// oxlint-disable-next-line eslint-js/no-restricted-syntax -- the assertion is about formatted date and clock text, whose shape is a pattern
const DATE_OR_CLOCK_TEXT = /\d{4}-\d{2}-\d{2}|\d{2}:\d{2}/;

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { errAsync, okAsync } from "neverthrow";
import type { Pool } from "pg";
import { z } from "zod";

import { type Connectable } from "../../lib/db-result.js";
import { presentFirst } from "../../lib/present.js";
import type { Querier } from "../../state/db.js";

import { createCapturingLogger } from "../../__tests__/setup/logger.js";
import { asKept, keepingRecorder, keptFacts } from "../../__tests__/setup/prov-facts.js";
import { withSchema } from "../../__tests__/setup/postgres.js";
import { noDeadRun, recordingRunLauncher, START_REFUSED } from "../../__tests__/setup/run-launcher.js";
import { makeLocalAuth } from "../../auth/local-auth-context.js";
import { createInMemoryCatalog, testCatalogServices, TEST_RUN_MODELS } from "../../catalog/memory.js";
import type { AuthorizeRunInput, RunAuthorizer } from "../../execution/run-authorizer.js";
import { storedMessagesToChat } from "../../memory/conversation-display-replay.js";
import { createThreadHistory } from "../../memory/thread-history.js";
import { createThreadStore } from "../../memory/thread-store.js";
import { archiveThreadRow } from "../../memory/__fixtures__/archive-thread.js";
import { setAnalysisProject } from "../../state/outputs.js";
import { insertRun, updateRunStatus, upsertAnalysis, upsertPlan } from "../../state/index.js";
import type { ProvenanceSeam } from "../../provenance/seam.js";
import { launchPlanRun } from "../../tools/execute-analysis.js";
import { approvePlan, type ApprovePlanDeps } from "../approve-plan.js";

const ANALYSIS_ID = "analysis-approve-1";
const OTHER_ANALYSIS_ID = "analysis-approve-2";
const THREAD_ID = "thread-approve-1";
const PLAN_ID = "pln-0000000a";
const NEWER_PLAN_ID = "pln-0000000b";
const IDENTITY = { user: "person-1", org: "org-1" };

function step(id: string) {
    return {
        id,
        name: `Step ${id}`,
        track: "test",
        step_type: "analysis",
        question: `do ${id}`,
        acceptance_criteria: ["completes"],
        depends_on: [],
        agent: "analyst",
        maxSteps: 30,
    };
}

const plan = { title: "Differential expression", analytical_narrative: "test plan", steps: [step("step-a")], created_at: "2026-01-01T00:00:00Z" };

let pool: Pool;
let drop: () => Promise<void>;

beforeEach(async () => {
    ({ pool, drop } = await withSchema("approve_plan"));
    (await upsertAnalysis(pool, ANALYSIS_ID))._unsafeUnwrap();
    (await upsertAnalysis(pool, OTHER_ANALYSIS_ID))._unsafeUnwrap();
    (await createThreadStore(pool).createThread({ userId: "u-1", threadId: THREAD_ID, analysisId: ANALYSIS_ID }))._unsafeUnwrap();
    (await upsertPlan(pool, { planId: PLAN_ID, analysisId: ANALYSIS_ID, plan }))._unsafeUnwrap();
});

afterEach(async () => {
    await drop();
});

/** The doubles of the approval: a launcher that records each launch, and an authorizer that notes its input. */
function doubles(over: { failsToStart?: boolean; losesTheAnswer?: boolean } = {}) {
    const { runLauncher, launches } = recordingRunLauncher(pool, over);
    const authorizations: AuthorizeRunInput[] = [];
    const runAuthorizer: RunAuthorizer = {
        authorize: (input) => {
            authorizations.push(input);
            return okAsync({
                runSession: {
                    identity: { user: "u-1", org: "org-1" },
                    scope: { kind: "analysis", analysisId: ANALYSIS_ID, projectId: "p1" },
                    provenance: { agentId: "approvePlan", callPath: ["approvePlan"] },
                    runFrame: input.frame,
                    auth: makeLocalAuth(),
                },
                mandateId: null,
            });
        },
        revoke: () => okAsync(undefined),
        revokeByMandateId: () => okAsync(undefined),
        suspend: () => okAsync(undefined),
        renew: () => okAsync(undefined),
    };
    return { launches, authorizations, runLauncher, runAuthorizer };
}

function depsOf(d: ReturnType<typeof doubles>, over: Partial<ApprovePlanDeps> = {}): ApprovePlanDeps {
    return {
        pool,
        executeAnalysisWorkflow: () => {
            return Promise.reject(new Error("the launcher starts the workflow"));
        },
        runAuthorizer: d.runAuthorizer,
        runLauncher: d.runLauncher,
        endDeadRun: noDeadRun,
        runModels: TEST_RUN_MODELS,
        services: testCatalogServices(createInMemoryCatalog()),
        ...over,
    };
}

const auth = makeLocalAuth();
const input = ({ newestRunId = null, ...over }: Partial<Parameters<typeof approvePlan>[1]> = {}): Parameters<typeof approvePlan>[1] => ({
    analysisId: ANALYSIS_ID,
    projectId: "p1",
    threadId: THREAD_ID,
    planId: PLAN_ID,
    newestRunId,
    identity: IDENTITY,
    auth,
    ...over,
});

async function runRows(): Promise<Array<{ run_id: string; thread_id: string | null; status: string }>> {
    const { rows } = await pool.query<{ run_id: string; thread_id: string | null; status: string }>(
        "SELECT run_id, thread_id, status FROM cortex_runs ORDER BY started_at, run_id",
    );
    return rows;
}

async function threadRowCount(): Promise<number> {
    const { rows } = await pool.query<{ n: number }>("SELECT count(*)::int AS n FROM messages WHERE thread_id = $1", [THREAD_ID]);
    return rows[0]?.n ?? 0;
}

describe("approvePlan", () => {
    it("starts the run on the thread with no model call, and gives the display message of the record", async () => {
        const d = doubles();

        const approval = (await approvePlan(depsOf(d), input()))._unsafeUnwrap();

        expect(approval).toMatchObject({ planId: PLAN_ID, started: true });
        expect(d.launches.map((launch) => launch.workflowId)).toEqual([approval.runId]);
        expect(await runRows()).toEqual([{ run_id: approval.runId, thread_id: THREAD_ID, status: "running" }]);
        expect(approval.message?.role).toBe("system");
        expect(approval.message?.parts.map((part) => part.type)).toEqual(["data-plan-approval", "data-run-card"]);
    });

    describe("with a log of the host", () => {
        const analysisId = "aaaaaaaa-0000-4000-8000-000000000001";
        const threadId = "thread-with-log";
        const planId = "pln-0000000c";
        beforeEach(async () => {
            (await upsertAnalysis(pool, analysisId))._unsafeUnwrap();
            (await createThreadStore(pool).createThread({ userId: IDENTITY.user, threadId, analysisId }))._unsafeUnwrap();
            (await upsertPlan(pool, { planId, analysisId, plan }))._unsafeUnwrap();
        });

        it("keeps the approval with the person and its time (provenance-recorder, scenario: A person approves a plan)", async () => {
            const before = Date.now();
            const { runId } = (
                await approvePlan(depsOf(doubles(), { provRecorder: keepingRecorder(pool) }), input({ analysisId, threadId, planId }))
            )._unsafeUnwrap();

            const { rows } = await pool.query<{ approved_at: string }>("SELECT approved_at FROM cortex_runs WHERE run_id = $1", [runId]);
            const atMs = new Date(rows[0]?.approved_at ?? "").getTime();
            expect(atMs).toBeGreaterThanOrEqual(before);
            expect(await keptFacts(pool, analysisId)).toEqual(
                asKept([{ type: "plan_approved", analysisId, runId, threadId, planId, userId: IDENTITY.user, atMs }]),
            );
        });

        it("keeps no approval when the launch rolls back (scenario: A launch that starts nothing)", async () => {
            const deps = depsOf(doubles({ failsToStart: true }), { provRecorder: keepingRecorder(pool) });

            expect((await approvePlan(deps, input({ analysisId, threadId, planId })))._unsafeUnwrapErr()).toEqual({
                type: "launch_failed",
                cause: START_REFUSED,
            });

            expect(await keptFacts(pool, analysisId)).toEqual([]);
        });

        it("keeps no approval for a launch of an agent (scenario: A launch with no approval)", async () => {
            const session = {
                identity: IDENTITY,
                scope: { kind: "analysis", analysisId, projectId: "p1", threadId },
                provenance: { agentId: "conversation-agent", callPath: [] },
                auth,
            } as const;

            expect((await launchPlanRun(depsOf(doubles(), { provRecorder: keepingRecorder(pool) }), { session, planId }))._unsafeUnwrap().started).toBe(true);

            expect(await keptFacts(pool, analysisId)).toEqual([]);
        });
    });

    it("moves the analysis to the project of the scope of the approval", async () => {
        (await setAnalysisProject(pool, ANALYSIS_ID, "p-earlier"))._unsafeUnwrap();

        (await approvePlan(depsOf(doubles()), input()))._unsafeUnwrap();

        const { rows } = await pool.query<{ project_id: string }>("SELECT project_id FROM cortex_analysis_projects WHERE analysis_id = $1", [ANALYSIS_ID]);
        expect(rows).toEqual([{ project_id: "p1" }]);
    });

    it("runs the approval under the session of the host with the provenance plan-approval", async () => {
        const d = doubles();

        (await approvePlan(depsOf(d), input()))._unsafeUnwrap();

        expect(d.authorizations).toHaveLength(1);
        expect(presentFirst(d.authorizations).auth).toBe(auth);
        expect(presentFirst(d.authorizations).scope).toEqual({ kind: "analysis", analysisId: ANALYSIS_ID, projectId: "p1", threadId: THREAD_ID });
        expect(presentFirst(d.authorizations).provenance).toEqual({ agentId: "plan-approval", callPath: ["plan-approval"] });
    });

    it("puts the approval into the input of the run, and the part and the row of the run carry the same instant and approver", async () => {
        const d = doubles();

        const approval = (await approvePlan(depsOf(d), input()))._unsafeUnwrap();

        const launch = presentFirst(d.launches);
        const { approval: approved } = z
            .object({ approval: z.strictObject({ threadId: z.string(), atMs: z.number(), approvedBy: z.string() }) })
            .parse(launch.input);
        const { atMs } = approved;
        expect(approved).toEqual({ threadId: THREAD_ID, atMs, approvedBy: IDENTITY.user });
        expect(atMs).toBeLessThanOrEqual(launch.atMs);
        const approvalMessage = approval.message;
        if (approvalMessage === null) throw new Error("the approval carries no message");
        const part = approvalMessage.parts[0];
        expect(part).toEqual({
            type: "data-plan-approval",
            planId: PLAN_ID,
            runId: approval.runId,
            approvedAt: new Date(atMs).toISOString(),
            approvedBy: IDENTITY.user,
        });
        const { rows } = await pool.query("SELECT approved_at, user_id FROM cortex_runs WHERE run_id = $1", [approval.runId]);
        expect(rows).toEqual([{ approved_at: new Date(atMs), user_id: IDENTITY.user }]);
    });

    it.each([
        ["at the commit", false],
        ["when the answer of the commit is lost", true],
    ])("emits the approval with the session of the run %s, thus a cancel before the body starts keeps it", async (_name, losesTheAnswer) => {
        const d = doubles({ losesTheAnswer });
        const emitted: Parameters<NonNullable<ProvenanceSeam["emitSessionEvent"]>>[] = [];

        const approval = (
            await approvePlan(depsOf(d, { provenance: { emitSessionEvent: (event, session) => emitted.push([event, session]) } }), input())
        )._unsafeUnwrap();

        expect(emitted).toEqual([
            [
                expect.objectContaining({ type: "approve-plan", threadId: THREAD_ID, planId: PLAN_ID, runId: approval.runId, approvedBy: IDENTITY.user }),
                expect.objectContaining({ runFrame: { runId: approval.runId } }),
            ],
        ]);
    });

    it("tells the next turn the record text with the ids and no time", async () => {
        const d = doubles();

        const approval = (await approvePlan(depsOf(d), input()))._unsafeUnwrap();

        const history = (await createThreadHistory(pool).loadRecent(THREAD_ID))._unsafeUnwrap();
        expect(history).toHaveLength(1);
        expect(presentFirst(history).role).toBe("user");
        expect(JSON.stringify(presentFirst(history).content)).toContain(`The person approved plan ${PLAN_ID}. Run ${approval.runId} started.`);
        expect(DATE_OR_CLOCK_TEXT.test(JSON.stringify(presentFirst(history).content))).toBe(false);
    });

    it("shows the approval and the run card in the transcript, and the result message equals the transcript message but for the row time", async () => {
        const d = doubles();

        const approval = (await approvePlan(depsOf(d), input()))._unsafeUnwrap();

        const transcript = storedMessagesToChat((await createThreadHistory(pool).loadAll(THREAD_ID))._unsafeUnwrap().flat());
        expect(transcript).toHaveLength(1);
        const { createdAt, ...rest } = presentFirst(transcript);
        expect(createdAt).toBeDefined();
        expect(approval.message).toEqual(rest);
        expect(rest.parts).toMatchObject([
            { type: "data-plan-approval", planId: PLAN_ID, runId: approval.runId, approvedBy: IDENTITY.user },
            { type: "data-run-card", runId: approval.runId, planId: PLAN_ID, title: "Differential expression", stepCount: 1 },
        ]);
    });

    it("refuses a replaced plan with the newest plan that names it as its parent, and writes nothing", async () => {
        (await upsertPlan(pool, { planId: NEWER_PLAN_ID, analysisId: ANALYSIS_ID, plan, parentPlanId: PLAN_ID }))._unsafeUnwrap();
        const d = doubles();

        const refusal = (await approvePlan(depsOf(d), input()))._unsafeUnwrapErr();

        expect(refusal).toEqual({ type: "superseded", supersededBy: NEWER_PLAN_ID });
        expect(await runRows()).toEqual([]);
        expect(await threadRowCount()).toBe(0);
        expect(d.launches).toEqual([]);
    });

    it("refuses the draft of the chat of another person as an unknown plan, and starts nothing", async () => {
        (await upsertPlan(pool, { planId: NEWER_PLAN_ID, analysisId: ANALYSIS_ID, threadId: THREAD_ID, plan }))._unsafeUnwrap();
        const d = doubles();

        const refusal = (await approvePlan(depsOf(d), input({ planId: NEWER_PLAN_ID })))._unsafeUnwrapErr();
        const own = (await approvePlan(depsOf(d), input({ planId: NEWER_PLAN_ID, identity: { user: "u-1", org: "org-1" } })))._unsafeUnwrap();

        expect(refusal).toEqual({ type: "plan_not_found", planId: NEWER_PLAN_ID });
        expect((await runRows()).map((run) => run.run_id)).toEqual([own.runId]);
    });

    it("runs a plan again beside a hidden revision of another person, and refuses it after that revision ran", async () => {
        (await insertRun(pool, { runId: "r-1", analysisId: ANALYSIS_ID, threadId: null, workflowName: "executeAnalysis", planId: PLAN_ID }))._unsafeUnwrap();
        (await updateRunStatus(pool, "r-1", "completed"))._unsafeUnwrap();
        (await upsertPlan(pool, { planId: NEWER_PLAN_ID, analysisId: ANALYSIS_ID, threadId: THREAD_ID, plan, parentPlanId: PLAN_ID }))._unsafeUnwrap();
        const d = doubles();

        const byOwner = (await approvePlan(depsOf(d), input({ newestRunId: "r-1", identity: { user: "u-1", org: "org-1" } })))._unsafeUnwrapErr();
        const again = (await approvePlan(depsOf(d), input({ newestRunId: "r-1" })))._unsafeUnwrap();
        (
            await insertRun(pool, { runId: "r-2", analysisId: ANALYSIS_ID, threadId: null, workflowName: "executeAnalysis", planId: NEWER_PLAN_ID })
        )._unsafeUnwrap();
        const afterRun = (await approvePlan(depsOf(d), input({ newestRunId: again.runId })))._unsafeUnwrapErr();

        expect(byOwner).toEqual({ type: "superseded", supersededBy: NEWER_PLAN_ID });
        expect(again.started).toBe(true);
        expect(JSON.stringify(again)).not.toContain(NEWER_PLAN_ID);
        expect(afterRun).toEqual({ type: "superseded", supersededBy: NEWER_PLAN_ID });
    });

    it("refuses a plan of another analysis and an unknown plan with plan_not_found", async () => {
        (await upsertPlan(pool, { planId: "pln-0000000c", analysisId: OTHER_ANALYSIS_ID, plan }))._unsafeUnwrap();
        const d = doubles();

        const foreign = (await approvePlan(depsOf(d), input({ planId: "pln-0000000c" })))._unsafeUnwrapErr();
        const unknown = (await approvePlan(depsOf(d), input({ planId: "pln-0000000d" })))._unsafeUnwrapErr();

        expect(foreign).toEqual({ type: "plan_not_found", planId: "pln-0000000c" });
        expect(unknown).toEqual({ type: "plan_not_found", planId: "pln-0000000d" });
        expect(await runRows()).toEqual([]);
    });

    it("refuses an archived thread, an unknown thread, and a thread of another analysis with thread_not_found", async () => {
        const store = createThreadStore(pool);
        (await store.createThread({ userId: "u-1", threadId: "thread-archived", analysisId: ANALYSIS_ID }))._unsafeUnwrap();
        await archiveThreadRow(pool, "thread-archived");
        (await store.createThread({ userId: "u-1", threadId: "thread-foreign", analysisId: OTHER_ANALYSIS_ID }))._unsafeUnwrap();
        const d = doubles();

        for (const threadId of ["thread-archived", "thread-missing", "thread-foreign"]) {
            expect((await approvePlan(depsOf(d), input({ threadId })))._unsafeUnwrapErr()).toEqual({ type: "thread_not_found" });
        }
        expect(await runRows()).toEqual([]);
        expect(d.launches).toEqual([]);
    });

    it("records nothing for a plan with an active run, and gives that run with started false", async () => {
        (
            await insertRun(pool, { runId: "r-active", analysisId: ANALYSIS_ID, threadId: null, workflowName: "executeAnalysis", planId: PLAN_ID })
        )._unsafeUnwrap();
        const d = doubles();

        const approval = (await approvePlan(depsOf(d), input({ newestRunId: "r-active" })))._unsafeUnwrap();

        expect(approval).toEqual({ planId: PLAN_ID, runId: "r-active", started: false, message: null });
        expect(await threadRowCount()).toBe(0);
        expect(d.launches).toEqual([]);
    });

    it("records nothing for a stale view of a plan whose run ended, and starts no run", async () => {
        (
            await insertRun(pool, { runId: "r-ended", analysisId: ANALYSIS_ID, threadId: null, workflowName: "executeAnalysis", planId: PLAN_ID })
        )._unsafeUnwrap();
        (await updateRunStatus(pool, "r-ended", "completed"))._unsafeUnwrap();
        const d = doubles();

        const approval = (await approvePlan(depsOf(d), input({ newestRunId: null })))._unsafeUnwrap();

        expect(approval).toEqual({ planId: PLAN_ID, runId: "r-ended", started: false, message: null });
        expect((await runRows()).map((row) => row.run_id)).toEqual(["r-ended"]);
        expect(await threadRowCount()).toBe(0);
        expect(d.launches).toEqual([]);
    });

    it("runs the plan again when the view shows the newest run", async () => {
        (
            await insertRun(pool, { runId: "r-ended", analysisId: ANALYSIS_ID, threadId: null, workflowName: "executeAnalysis", planId: PLAN_ID })
        )._unsafeUnwrap();
        (await updateRunStatus(pool, "r-ended", "completed"))._unsafeUnwrap();
        const d = doubles();

        const approval = (await approvePlan(depsOf(d), input({ newestRunId: "r-ended" })))._unsafeUnwrap();

        expect(approval.started).toBe(true);
        expect(approval.runId).not.toBe("r-ended");
        expect(approval.message?.parts.map((part) => part.type)).toEqual(["data-plan-approval", "data-run-card"]);
        expect(d.launches.map((launch) => launch.workflowId)).toEqual([approval.runId]);
    });

    it("refuses a view of a run that the plan does not have with run_not_found", async () => {
        const d = doubles();

        const refusal = (await approvePlan(depsOf(d), input({ newestRunId: "r-missing" })))._unsafeUnwrapErr();

        expect(refusal).toEqual({ type: "run_not_found", runId: "r-missing" });
        expect(await runRows()).toEqual([]);
        expect(d.launches).toEqual([]);
    });

    it("passes a refusal of the launch through, and starts and appends nothing", async () => {
        const d = doubles();
        const refusing: RunAuthorizer = { ...d.runAuthorizer, authorize: () => errAsync({ reason: "mint refused", suspend: false }) };

        const refusal = (await approvePlan(depsOf(d, { runAuthorizer: refusing }), input()))._unsafeUnwrapErr();

        expect(refusal).toEqual({ type: "not_authorized", kind: "failed", transient: false, reason: "mint refused" });
        expect(d.launches).toEqual([]);
        expect(await threadRowCount()).toBe(0);
    });

    it("passes a failed start through as launch_failed", async () => {
        const d = doubles({ failsToStart: true });

        const refusal = (await approvePlan(depsOf(d), input()))._unsafeUnwrapErr();

        expect(refusal).toEqual({ type: "launch_failed", cause: START_REFUSED });
        expect(d.launches).toEqual([]);
        expect(await threadRowCount()).toBe(0);
    });

    it("gives the run with message null, and logs the failure, when the append of the record fails", async () => {
        const d = doubles();
        const logger = createCapturingLogger();
        // The launcher holds the pool of the test, thus only the append of the record takes a connection of this one.
        const flaky: Querier & Connectable = {
            query: (textOrConfig, values) => pool.query(textOrConfig, values),
            connect: () => Promise.reject(new Error("append boom")),
        };

        const approval = (await approvePlan(depsOf(d, { pool: flaky, logger }), input()))._unsafeUnwrap();

        expect(approval).toMatchObject({ planId: PLAN_ID, started: true, message: null });
        expect(await runRows()).toEqual([{ run_id: approval.runId, thread_id: THREAD_ID, status: "running" }]);
        expect(logger.records.filter((record) => record.level === "error").map((record) => record.msg)).toEqual([
            "[approve-plan] the approval record could not be appended",
        ]);
    });
});
