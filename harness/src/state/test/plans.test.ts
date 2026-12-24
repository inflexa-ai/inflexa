// oxlint-disable-next-line eslint-js/no-restricted-syntax -- the parent index definition that the migration declares, over the qualified table name
const PARENT_INDEX_DDL = /ON \S*cortex_plans USING btree \(parent_plan_id\)$/;
// oxlint-disable-next-line eslint-js/no-restricted-syntax -- the runs index definition that the migration declares, over the qualified table name
const RUNS_INDEX_DDL = /ON \S*cortex_runs USING btree \(analysis_id, plan_id, started_at DESC, run_id DESC\)$/;

import { errorMessageOf } from "../../lib/thrown.js";
import { textOf } from "../../lib/unknown-text.js";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import type { Pool } from "pg";

import { countingQuerier } from "../../__tests__/setup/counting-querier.js";
import { withSchema } from "../../__tests__/setup/postgres.js";
import { upsertAnalysis } from "../analyses.js";
import type { Querier } from "../db.js";
import { loadPlan, loadPlanRecord, queryPlanPage, queryWaitingPlans, upsertPlan, type PlanViewer, type WaitingPlanPage } from "../plans.js";

async function countPlans(pool: Pool, planId: string): Promise<number> {
    const r = await pool.query<{ n: number }>({
        text: "SELECT count(*)::int AS n FROM cortex_plans WHERE plan_id = $1",
        values: [planId],
    });
    const row = r.rows[0];
    if (row === undefined) throw new Error("the count query returned no row");
    return row.n;
}

describe("upsertPlan", () => {
    let pool: Pool;
    let drop: () => Promise<void>;

    beforeAll(async () => {
        const ctx = await withSchema("plans_upsert");
        pool = ctx.pool;
        drop = ctx.drop;
        // cortex_plans.analysis_id has an FK to cortex_analysis_state — seed both
        // analyses the parent-scope cases reference.
        (await upsertAnalysis(pool, "analysis-1", null))._unsafeUnwrap();
        (await upsertAnalysis(pool, "analysis-2", null))._unsafeUnwrap();
    });

    afterAll(async () => {
        await drop();
    });

    it("persists a fresh plan that loadPlan round-trips", async () => {
        const plan = { title: "t", steps: [{ id: "s1" }] };
        (await upsertPlan(pool, { planId: "pln-00000001", analysisId: "analysis-1", plan }))._unsafeUnwrap();

        const loaded = (await loadPlan(pool, "pln-00000001", { analysisId: "analysis-1", viewer: "system" }))._unsafeUnwrap();
        expect(loaded).toEqual(plan);
    });

    it("re-upserting the same id is a no-op success — one row survives, first payload kept", async () => {
        const first = { v: 1 };
        const second = { v: 2 };
        (await upsertPlan(pool, { planId: "pln-0000000a", analysisId: "analysis-1", plan: first }))._unsafeUnwrap();
        (await upsertPlan(pool, { planId: "pln-0000000a", analysisId: "analysis-1", plan: second }))._unsafeUnwrap();

        expect(await countPlans(pool, "pln-0000000a")).toBe(1);
        // ON CONFLICT DO NOTHING leaves the original row untouched.
        const loaded = (await loadPlan(pool, "pln-0000000a", { analysisId: "analysis-1", viewer: "system" }))._unsafeUnwrap();
        expect(loaded).toEqual(first);
    });

    it("rejects an id that is not the pln-<8hex> shape before any write", () => {
        expect(() => upsertPlan(pool, { planId: "not-a-plan-id", analysisId: "analysis-1", plan: {} })).toThrow("pln-<8hex>");
    });

    it("enforces the parent-scope check when the parent belongs to another analysis", async () => {
        (await upsertPlan(pool, { planId: "pln-000000b0", analysisId: "analysis-1", plan: {} }))._unsafeUnwrap();

        let message = "";
        try {
            (
                await upsertPlan(pool, {
                    planId: "pln-000000b1",
                    analysisId: "analysis-2",
                    plan: {},
                    parentPlanId: "pln-000000b0",
                })
            )._unsafeUnwrap();
        } catch (err) {
            message = errorMessageOf(err) ?? textOf(err);
        }
        expect(message).toContain("different analysis");
        // The child row was never written — the throw short-circuits before INSERT.
        expect(await countPlans(pool, "pln-000000b1")).toBe(0);
    });

    it("accepts a parent in the same analysis", async () => {
        (await upsertPlan(pool, { planId: "pln-000000c0", analysisId: "analysis-1", plan: {} }))._unsafeUnwrap();
        (
            await upsertPlan(pool, {
                planId: "pln-000000c1",
                analysisId: "analysis-1",
                plan: {},
                parentPlanId: "pln-000000c0",
            })
        )._unsafeUnwrap();
        expect(await countPlans(pool, "pln-000000c1")).toBe(1);
    });

    it("persists a plan for an analysis that has no cortex_analysis_state row yet", async () => {
        const plan = { title: "no-inputs", steps: [{ id: "s1" }] };
        (await upsertPlan(pool, { planId: "pln-000000d0", analysisId: "analysis-unseeded", plan }))._unsafeUnwrap();

        const loaded = (await loadPlan(pool, "pln-000000d0", { analysisId: "analysis-unseeded", viewer: "system" }))._unsafeUnwrap();
        expect(loaded).toEqual(plan);
    });
});

describe("a plan is a draft of its chat until a run names it", () => {
    const PARENT = "pln-000000e0";
    const DRAFT = "pln-000000e1";
    let pool: Pool;
    let drop: () => Promise<void>;

    beforeEach(async () => {
        ({ pool, drop } = await withSchema("plans_draft"));
        await pool.query(
            "INSERT INTO cortex_analysis_threads (thread_id, analysis_id, user_id) VALUES ('chat-1', 'analysis-1', 'u1'), ('chat-2', 'analysis-1', 'u2')",
        );
        (await upsertPlan(pool, { planId: PARENT, analysisId: "analysis-1", plan: { title: "Parent" } }))._unsafeUnwrap();
        (
            await upsertPlan(pool, { planId: DRAFT, analysisId: "analysis-1", threadId: "chat-1", plan: { title: "Draft" }, parentPlanId: PARENT })
        )._unsafeUnwrap();
    });

    afterEach(async () => {
        await drop();
    });

    /** What the person reads: the title of the draft in the two reads, and the revision of the parent. */
    async function viewOf(userId?: string): Promise<{ plan: unknown; record: unknown; supersededBy: unknown }> {
        const opts = { analysisId: "analysis-1", viewer: userId === undefined ? ("system" as const) : { userId } };
        return {
            plan: (await loadPlan(pool, DRAFT, opts))._unsafeUnwrap(),
            record: (await loadPlanRecord(pool, DRAFT, opts))._unsafeUnwrap()?.plan ?? null,
            supersededBy: (await loadPlanRecord(pool, PARENT, opts))._unsafeUnwrap()?.supersededBy,
        };
    }

    const SEEN = { plan: { title: "Draft" }, record: { title: "Draft" }, supersededBy: DRAFT };
    const HIDDEN = { plan: null, record: null, supersededBy: null };

    it("gives the draft and its revision to the person of the chat and to the system, and not to a second person", async () => {
        expect(await viewOf("u1")).toEqual(SEEN);
        expect(await viewOf()).toEqual(SEEN);
        expect(await viewOf("u2")).toEqual(HIDDEN);
    });

    it("keeps the draft with its person after the archive of the chat", async () => {
        await pool.query("UPDATE cortex_analysis_threads SET deleted_at = now() WHERE thread_id = 'chat-1'");
        expect(await viewOf("u1")).toEqual(SEEN);
        expect(await viewOf("u2")).toEqual(HIDDEN);
    });

    it("gives a plan that ran to each person, and a run of another analysis opens nothing", async () => {
        const run = (runId: string, analysisId: string) =>
            pool.query("INSERT INTO cortex_runs (run_id, analysis_id, plan_id, workflow_name, status, started_at) VALUES ($1, $2, $3, 'w', 'failed', $4)", [
                runId,
                analysisId,
                DRAFT,
                "2026-01-01T00:00:00.000Z",
            ]);
        await run("r-other", "analysis-2");
        expect(await viewOf("u2")).toEqual(HIDDEN);
        await run("r-own", "analysis-1");
        expect(await viewOf("u2")).toEqual(SEEN);
    });

    it("does not open a draft through a chat of another analysis", async () => {
        await pool.query("INSERT INTO cortex_analysis_threads (thread_id, analysis_id, user_id) VALUES ('chat-other', 'analysis-2', 'u2')");
        await pool.query("UPDATE cortex_plans SET thread_id = 'chat-other' WHERE plan_id = $1", [DRAFT]);
        expect(await viewOf("u2")).toEqual(HIDDEN);
    });

    it("gives the newest revision that the person sees, behind a newer draft of another person", async () => {
        const older = "pln-000000e2";
        await seedPlan(pool, { planId: older, analysisId: "analysis-1", parentPlanId: PARENT, createdAt: "2026-01-01T00:00:00.000Z" });
        expect((await viewOf("u1")).supersededBy).toBe(DRAFT);
        expect((await viewOf("u2")).supersededBy).toBe(older);
    });

    it("does not name the parent of a plan when the person does not see the parent", async () => {
        const revision = "pln-000000e3";
        await seedPlan(pool, { planId: revision, analysisId: "analysis-1", parentPlanId: DRAFT, createdAt: "2026-01-01T00:00:00.000Z" });
        const parentFor = async (viewer: PlanViewer): Promise<unknown> =>
            (await loadPlanRecord(pool, revision, { analysisId: "analysis-1", viewer }))._unsafeUnwrap()?.parentPlanId;
        expect(await parentFor({ userId: "u1" })).toBe(DRAFT);
        expect(await parentFor("system")).toBe(DRAFT);
        expect(await parentFor({ userId: "u2" })).toBeNull();
    });

    it("refuses an ad hoc plan with no chat", async () => {
        const stored = await upsertPlan(pool, { planId: "pln-000000e4", analysisId: "analysis-1", adHoc: true, plan: {} });
        expect(stored._unsafeUnwrapErr()).toMatchObject({ cause: { constraint: "cortex_plans_ad_hoc_has_a_chat" } });
        expect(await countPlans(pool, "pln-000000e4")).toBe(0);
    });

    it("gives a plan with no stored chat to each person", async () => {
        await pool.query("UPDATE cortex_plans SET thread_id = NULL WHERE plan_id = $1", [DRAFT]);
        expect(await viewOf("u2")).toEqual(SEEN);
    });
});

async function seedPlan(pool: Pool, row: { planId: string; analysisId: string; parentPlanId?: string; createdAt: string; plan?: unknown }): Promise<void> {
    await pool.query({
        text: "INSERT INTO cortex_plans (plan_id, analysis_id, plan, parent_plan_id, created_at) VALUES ($1, $2, $3, $4, $5)",
        values: [row.planId, row.analysisId, JSON.stringify(row.plan ?? { steps: [] }), row.parentPlanId ?? null, row.createdAt],
    });
}

describe("queryWaitingPlans", () => {
    // The read compares with the clock of the database, thus each time of a row is an age before now.
    const NOW = Date.now();
    const daysAgo = (days: number): string => new Date(NOW - days * 86_400_000).toISOString();

    let pool: Pool;
    let drop: () => Promise<void>;

    beforeEach(async () => {
        ({ pool, drop } = await withSchema("plans_waiting"));
        for (const analysisId of ["a1", "a2"]) (await upsertAnalysis(pool, analysisId, null))._unsafeUnwrap();
        await seedThread("t1", "a1", "u1");
        await seedThread("t2", "a2", "u1");
    });

    afterEach(async () => {
        await drop();
    });

    async function seedThread(threadId: string, analysisId: string, userId: string, archived = false): Promise<void> {
        await pool.query(
            `INSERT INTO cortex_analysis_threads (thread_id, analysis_id, user_id, deleted_at)
             VALUES ($1, $2, $3, CASE WHEN $4::boolean THEN now() END)`,
            [threadId, analysisId, userId, archived],
        );
    }

    async function waitingPlan(
        planId: string,
        over: { analysisId?: string; threadId?: string | null; createdAt?: string; plan?: unknown; parentPlanId?: string } = {},
    ): Promise<void> {
        await pool.query(`INSERT INTO cortex_plans (plan_id, analysis_id, plan, parent_plan_id, created_at, thread_id) VALUES ($1, $2, $3, $4, $5, $6)`, [
            planId,
            over.analysisId ?? "a1",
            JSON.stringify(over.plan ?? {}),
            over.parentPlanId ?? null,
            over.createdAt ?? daysAgo(1),
            over.threadId === undefined ? "t1" : over.threadId,
        ]);
    }

    async function seedMessage(threadId: string, seq: number, createdAt: string): Promise<void> {
        await pool.query("INSERT INTO messages (thread_id, seq, message_envelope, tokens, created_at) VALUES ($1, $2, '{}'::json, 1, $3)", [
            threadId,
            seq,
            createdAt,
        ]);
    }

    async function read(over: { userId?: string; limit?: number; cursor?: string; querier?: Querier } = {}): Promise<WaitingPlanPage> {
        const { querier = pool, userId = "u1", limit = 50, cursor } = over;
        return (await queryWaitingPlans(querier, { analysisIds: ["a1", "a2"], userId, limit, cursor }))._unsafeUnwrap();
    }

    const planIds = async (): Promise<string[]> => (await read()).plans.map((plan) => plan.planId);

    it("leaves out an ad hoc plan of a live chat", async () => {
        await waitingPlan("pln-000000f0");
        (await upsertPlan(pool, { planId: "pln-000000f1", analysisId: "a1", threadId: "t1", adHoc: true, plan: {} }))._unsafeUnwrap();
        expect((await read()).plans.map((plan) => plan.planId)).toEqual(["pln-000000f0"]);
    });

    it("upsertPlan writes the thread, and a second write does not change it", async () => {
        const input = { planId: "pln-0000000a", analysisId: "a1", plan: {} };
        (await upsertPlan(pool, { ...input, threadId: "t1" }))._unsafeUnwrap();
        (await upsertPlan(pool, { ...input, threadId: "t9" }))._unsafeUnwrap();
        (await upsertPlan(pool, { ...input, planId: "pln-0000000b" }))._unsafeUnwrap();

        const { rows } = await pool.query("SELECT plan_id, thread_id FROM cortex_plans ORDER BY plan_id");

        expect(rows).toEqual([
            { plan_id: "pln-0000000a", thread_id: "t1" },
            { plan_id: "pln-0000000b", thread_id: null },
        ]);
    });

    it("A plan with no run waits, also after a later message", async () => {
        await waitingPlan("pln-0000000a");
        await seedMessage("t1", 0, daysAgo(2));
        await seedMessage("t1", 1, daysAgo(0));

        expect(await planIds()).toEqual(["pln-0000000a"]);
    });

    it("The fields of a waiting plan", async () => {
        const createdAt = daysAgo(1);
        await waitingPlan("pln-0000000a", { createdAt, plan: { title: " Liver DE " } });
        await waitingPlan("pln-0000000b", { createdAt: daysAgo(2), plan: { title: "  " } });

        expect(await read()).toEqual({
            plans: [
                { planId: "pln-0000000a", analysisId: "a1", threadId: "t1", createdAt, title: "Liver DE" },
                { planId: "pln-0000000b", analysisId: "a1", threadId: "t1", createdAt: daysAgo(2), title: null },
            ],
            nextCursor: null,
        });
    });

    it("A silent chat hides its plan", async () => {
        await waitingPlan("pln-0000000a", { createdAt: daysAgo(16) });
        await seedMessage("t1", 0, daysAgo(15));
        await waitingPlan("pln-0000000b", { createdAt: daysAgo(30), analysisId: "a2", threadId: "t2" });
        await seedMessage("t2", 0, daysAgo(1));

        expect(await planIds()).toEqual(["pln-0000000b"]);
    });

    it("A new message shows the plan again", async () => {
        await waitingPlan("pln-0000000a", { createdAt: daysAgo(16) });
        await seedMessage("t1", 0, daysAgo(15));
        expect(await planIds()).toEqual([]);

        await seedMessage("t1", 1, daysAgo(0));

        expect(await planIds()).toEqual(["pln-0000000a"]);
    });

    it("A page stays full when a silent plan is newer than the plans that show", async () => {
        await waitingPlan("pln-0000000a", { createdAt: daysAgo(16) });
        await seedMessage("t1", 0, daysAgo(15));
        await waitingPlan("pln-0000000b", { createdAt: daysAgo(20), analysisId: "a2", threadId: "t2" });
        await waitingPlan("pln-0000000c", { createdAt: daysAgo(30), analysisId: "a2", threadId: "t2" });
        await seedMessage("t2", 0, daysAgo(1));

        const page = await read({ limit: 2 });

        expect(page.plans.map((plan) => plan.planId)).toEqual(["pln-0000000b", "pln-0000000c"]);
        expect(page.nextCursor).toBeNull();
    });

    it("counts a chat as silent at 14 days, and takes the age of the plan in a chat with no message", async () => {
        await waitingPlan("pln-0000000a", { createdAt: daysAgo(14) });
        await waitingPlan("pln-0000000b", { createdAt: daysAgo(13.9) });

        expect(await planIds()).toEqual(["pln-0000000b"]);
        await seedMessage("t1", 0, daysAgo(14));
        expect(await planIds()).toEqual([]);
    });

    it("gives a null title for a title that is not text", async () => {
        await waitingPlan("pln-0000000a", { plan: { title: 7 } });

        expect((await read()).plans).toMatchObject([{ planId: "pln-0000000a", title: null }]);
    });

    it("A plan of a different analysis that names the plan as its parent does not hide it", async () => {
        await waitingPlan("pln-0000000a", { createdAt: daysAgo(2) });
        await waitingPlan("pln-0000000b", { analysisId: "a2", threadId: "t2", parentPlanId: "pln-0000000a" });

        expect(await planIds()).toEqual(["pln-0000000b", "pln-0000000a"]);
    });

    it("A plan whose thread belongs to a different analysis does not show", async () => {
        await waitingPlan("pln-0000000a", { analysisId: "a1", threadId: "t2" });

        expect(await planIds()).toEqual([]);
    });

    it("A run ends the wait", async () => {
        await waitingPlan("pln-0000000a");
        await pool.query(
            "INSERT INTO cortex_runs (run_id, analysis_id, plan_id, workflow_name, status, started_at) VALUES ('r1', 'a1', 'pln-0000000a', 'w', 'failed', 'x')",
        );

        expect(await planIds()).toEqual([]);
    });

    it("A newer plan replaces the plan", async () => {
        await waitingPlan("pln-0000000a");
        await waitingPlan("pln-0000000b", { parentPlanId: "pln-0000000a" });

        expect(await planIds()).toEqual(["pln-0000000b"]);
    });

    it("The plan of a different person, of a different analysis, with no chat, or of an archived chat does not show", async () => {
        await seedThread("t-u2", "a1", "u2");
        await seedThread("t-archived", "a1", "u1", true);
        (await upsertAnalysis(pool, "a3", null))._unsafeUnwrap();
        await seedThread("t3", "a3", "u1");
        await waitingPlan("pln-0000000a", { threadId: "t-u2" });
        await waitingPlan("pln-0000000b", { threadId: null });
        await waitingPlan("pln-0000000c", { threadId: "t-archived" });
        await waitingPlan("pln-0000000d", { analysisId: "a3", threadId: "t3" });

        expect(await planIds()).toEqual([]);
        expect((await read({ userId: "u2" })).plans.map((plan) => plan.planId)).toEqual(["pln-0000000a"]);
    });

    it("The pages hold each plan one time", async () => {
        await waitingPlan("pln-0000000a", { createdAt: daysAgo(2) });
        await waitingPlan("pln-0000000b", { createdAt: daysAgo(2), analysisId: "a2", threadId: "t2" });
        await waitingPlan("pln-0000000c", { createdAt: daysAgo(1) });

        const pages: string[][] = [];
        let cursor: string | undefined;
        do {
            const page = await read({ limit: 1, cursor });
            pages.push(page.plans.map((plan) => plan.planId));
            cursor = page.nextCursor ?? undefined;
        } while (cursor !== undefined && pages.length < 4);

        expect(pages).toEqual([["pln-0000000c"], ["pln-0000000b"], ["pln-0000000a"]]);
    });

    it("clamps the limit to 1 to 200", async () => {
        await pool.query(
            `INSERT INTO cortex_plans (plan_id, analysis_id, plan, created_at, thread_id)
             SELECT 'pln-' || lpad(to_hex(g), 8, '0'), 'a1', '{}'::jsonb, $1, 't1' FROM generate_series(1, 201) g`,
            [daysAgo(1)],
        );

        expect((await read({ limit: 0 })).plans).toHaveLength(1);
        expect((await read({ limit: 1000 })).plans).toHaveLength(200);
    });

    it("sends one statement for each length of the list, and none for an empty list", async () => {
        await waitingPlan("pln-0000000a");
        const { querier, calls } = countingQuerier(pool);

        await read({ querier });
        expect(calls()).toBe(1);
        (await queryWaitingPlans(querier, { analysisIds: Array.from({ length: 200 }, (_, i) => `a${i}`), userId: "u1", limit: 50 }))._unsafeUnwrap();
        expect(calls()).toBe(2);
        const empty = (await queryWaitingPlans(querier, { analysisIds: [], userId: "u1", limit: 50 }))._unsafeUnwrap();
        expect(empty).toEqual({ plans: [], nextCursor: null });
        expect(calls()).toBe(2);
    });

    it.each([
        "",
        "!!",
        Buffer.from("pln-0000000a").toString("base64url"),
        Buffer.from("soon:pln-0000000a").toString("base64url"),
        Buffer.from("2026-12-01T10:00:00Z:pln-0000000a").toString("base64url"),
    ])("A bad cursor of the waiting plans: %p", async (cursor) => {
        const { querier, calls } = countingQuerier(pool);

        const result = await queryWaitingPlans(querier, { analysisIds: ["a1"], userId: "u1", limit: 1, cursor });

        expect(result._unsafeUnwrapErr()).toEqual({ type: "invalid_cursor" });
        expect(calls()).toBe(0);
    });

    it("gives a failed query as a DbError", async () => {
        const rejecting: Querier = { query: () => Promise.reject(new Error("connection lost")) };

        const result = await queryWaitingPlans(rejecting, { analysisIds: ["a1"], userId: "u1", limit: 1 });

        expect(result._unsafeUnwrapErr()).toMatchObject({ type: "query_failed", op: "plans.queryWaitingPlans" });
    });
});

describe("loadPlanRecord", () => {
    let pool: Pool;
    let drop: () => Promise<void>;

    beforeAll(async () => {
        ({ pool, drop } = await withSchema("plans_record"));
        (await upsertAnalysis(pool, "a1", null))._unsafeUnwrap();
        (await upsertAnalysis(pool, "a2", null))._unsafeUnwrap();
    });

    afterAll(async () => {
        await drop();
    });

    it("names the newer plan on a revised plan, and the parent on the revision", async () => {
        const plan = { title: "first", steps: [{ id: "s1" }] };
        await seedPlan(pool, { planId: "pln-0000000a", analysisId: "a1", createdAt: "2026-10-01T00:00:00.000Z", plan });
        await seedPlan(pool, { planId: "pln-0000000b", analysisId: "a1", parentPlanId: "pln-0000000a", createdAt: "2026-10-02T00:00:00.000Z" });

        const first = (await loadPlanRecord(pool, "pln-0000000a", { analysisId: "a1", viewer: "system" }))._unsafeUnwrap();
        expect(first).toEqual({
            planId: "pln-0000000a",
            plan,
            parentPlanId: null,
            supersededBy: "pln-0000000b",
            createdAt: "2026-10-01T00:00:00.000Z",
        });

        const revision = (await loadPlanRecord(pool, "pln-0000000b", { analysisId: "a1", viewer: "system" }))._unsafeUnwrap();
        expect(revision?.parentPlanId).toBe("pln-0000000a");
        expect(revision?.supersededBy).toBeNull();
    });

    it("names the revision with the later creation time when two plans name the parent", async () => {
        await seedPlan(pool, { planId: "pln-000000c0", analysisId: "a1", createdAt: "2026-10-01T00:00:00.000Z" });
        await seedPlan(pool, { planId: "pln-000000c2", analysisId: "a1", parentPlanId: "pln-000000c0", createdAt: "2026-10-03T00:00:00.000Z" });
        await seedPlan(pool, { planId: "pln-000000c1", analysisId: "a1", parentPlanId: "pln-000000c0", createdAt: "2026-10-02T00:00:00.000Z" });

        const record = (await loadPlanRecord(pool, "pln-000000c0", { analysisId: "a1", viewer: "system" }))._unsafeUnwrap();
        expect(record?.supersededBy).toBe("pln-000000c2");
    });

    it("breaks a tie of creation times with the highest plan id", async () => {
        const at = "2026-10-04T00:00:00.000Z";
        await seedPlan(pool, { planId: "pln-000000d0", analysisId: "a1", createdAt: "2026-10-01T00:00:00.000Z" });
        await seedPlan(pool, { planId: "pln-000000d1", analysisId: "a1", parentPlanId: "pln-000000d0", createdAt: at });
        await seedPlan(pool, { planId: "pln-000000d2", analysisId: "a1", parentPlanId: "pln-000000d0", createdAt: at });

        const record = (await loadPlanRecord(pool, "pln-000000d0", { analysisId: "a1", viewer: "system" }))._unsafeUnwrap();
        expect(record?.supersededBy).toBe("pln-000000d2");
    });

    it("gives null for an unknown plan and for a plan of a different analysis", async () => {
        await seedPlan(pool, { planId: "pln-000000e0", analysisId: "a2", createdAt: "2026-10-01T00:00:00.000Z" });

        expect((await loadPlanRecord(pool, "pln-000000e0", { analysisId: "a1", viewer: "system" }))._unsafeUnwrap()).toBeNull();
        expect((await loadPlanRecord(pool, "pln-ffffffff", { analysisId: "a1", viewer: "system" }))._unsafeUnwrap()).toBeNull();
    });

    it("sends one statement for a found plan and for an absent plan", async () => {
        const found = countingQuerier(pool);
        (await loadPlanRecord(found.querier, "pln-0000000a", { analysisId: "a1", viewer: "system" }))._unsafeUnwrap();
        expect(found.calls()).toBe(1);

        const absent = countingQuerier(pool);
        (await loadPlanRecord(absent.querier, "pln-ffffffff", { analysisId: "a1", viewer: "system" }))._unsafeUnwrap();
        expect(absent.calls()).toBe(1);
    });
});

async function seedRun(pool: Pool, row: { runId: string; analysisId: string; planId: string | null; startedAt: string }): Promise<void> {
    await pool.query({
        text: `INSERT INTO cortex_runs (run_id, analysis_id, workflow_name, status, started_at, plan_id)
               VALUES ($1, $2, 'executeAnalysis', 'completed', $3, $4)`,
        values: [row.runId, row.analysisId, row.startedAt, row.planId],
    });
}

describe("queryPlanPage", () => {
    let pool: Pool;
    let drop: () => Promise<void>;

    beforeAll(async () => {
        ({ pool, drop } = await withSchema("plans_page"));
        for (const analysisId of ["pg-order", "pg-tie", "pg-runs", "pg-title", "pg-pages", "pg-iso-1", "pg-iso-2", "pg-stmt", "pg-empty", "pg-bad"]) {
            (await upsertAnalysis(pool, analysisId, null))._unsafeUnwrap();
        }
    });

    afterAll(async () => {
        await drop();
    });

    it("gives the newest plan first, with the lineage of each plan", async () => {
        await seedPlan(pool, { planId: "pln-0000000a", analysisId: "pg-order", createdAt: "2026-10-01T00:00:00.000Z" });
        await seedPlan(pool, { planId: "pln-0000000b", analysisId: "pg-order", parentPlanId: "pln-0000000a", createdAt: "2026-10-02T00:00:00.000Z" });

        const page = (await queryPlanPage(pool, "pg-order", { limit: 10, offset: 0 }))._unsafeUnwrap();

        expect(page.total).toBe(2);
        expect(page.entries).toEqual([
            {
                planId: "pln-0000000b",
                createdAt: "2026-10-02T00:00:00.000Z",
                title: null,
                parentPlanId: "pln-0000000a",
                supersededBy: null,
                newestRunId: null,
            },
            {
                planId: "pln-0000000a",
                createdAt: "2026-10-01T00:00:00.000Z",
                title: null,
                parentPlanId: null,
                supersededBy: "pln-0000000b",
                newestRunId: null,
            },
        ]);
    });

    it("orders equal creation times by the highest plan id first", async () => {
        const at = "2026-10-01T00:00:00.000Z";
        await seedPlan(pool, { planId: "pln-00000901", analysisId: "pg-tie", createdAt: at });
        await seedPlan(pool, { planId: "pln-00000902", analysisId: "pg-tie", createdAt: at });

        const page = (await queryPlanPage(pool, "pg-tie", { limit: 10, offset: 0 }))._unsafeUnwrap();

        expect(page.entries.map((e) => e.planId)).toEqual(["pln-00000902", "pln-00000901"]);
    });

    it("gives the newest run of each plan, null for a plan with no run, and ignores the runs of a different analysis", async () => {
        await seedPlan(pool, { planId: "pln-00000a01", analysisId: "pg-runs", createdAt: "2026-10-02T00:00:00.000Z" });
        await seedPlan(pool, { planId: "pln-00000a02", analysisId: "pg-runs", createdAt: "2026-10-01T00:00:00.000Z" });
        await seedRun(pool, { runId: "pg-r1", analysisId: "pg-runs", planId: "pln-00000a01", startedAt: "2026-10-03T00:00:00.000Z" });
        await seedRun(pool, { runId: "pg-r2", analysisId: "pg-runs", planId: "pln-00000a01", startedAt: "2026-10-04T00:00:00.000Z" });
        await seedRun(pool, { runId: "pg-r3", analysisId: "pg-order", planId: "pln-00000a02", startedAt: "2026-10-05T00:00:00.000Z" });

        const page = (await queryPlanPage(pool, "pg-runs", { limit: 10, offset: 0 }))._unsafeUnwrap();

        expect(page.entries.map((e) => [e.planId, e.newestRunId])).toEqual([
            ["pln-00000a01", "pg-r2"],
            ["pln-00000a02", null],
        ]);
    });

    it("gives the string title of the document, and null for a missing or a non-string title", async () => {
        await seedPlan(pool, { planId: "pln-00000b01", analysisId: "pg-title", createdAt: "2026-10-04T00:00:00.000Z", plan: { title: "Liver DE", steps: [] } });
        await seedPlan(pool, { planId: "pln-00000b02", analysisId: "pg-title", createdAt: "2026-10-03T00:00:00.000Z", plan: { steps: [] } });
        await seedPlan(pool, { planId: "pln-00000b03", analysisId: "pg-title", createdAt: "2026-10-02T00:00:00.000Z", plan: { title: 7 } });
        await seedPlan(pool, { planId: "pln-00000b04", analysisId: "pg-title", createdAt: "2026-10-01T00:00:00.000Z", plan: "not a document" });

        const page = (await queryPlanPage(pool, "pg-title", { limit: 10, offset: 0 }))._unsafeUnwrap();

        expect(page.entries.map((e) => [e.planId, e.title])).toEqual([
            ["pln-00000b01", "Liver DE"],
            ["pln-00000b02", null],
            ["pln-00000b03", null],
            ["pln-00000b04", null],
        ]);
    });

    it("gives disjoint pages, and an empty page past the end with the total", async () => {
        for (const [planId, day] of [
            ["pln-00000c01", "01"],
            ["pln-00000c02", "02"],
            ["pln-00000c03", "03"],
        ] as const) {
            await seedPlan(pool, { planId, analysisId: "pg-pages", createdAt: `2026-10-${day}T00:00:00.000Z` });
        }

        const first = (await queryPlanPage(pool, "pg-pages", { limit: 2, offset: 0 }))._unsafeUnwrap();
        const second = (await queryPlanPage(pool, "pg-pages", { limit: 2, offset: 2 }))._unsafeUnwrap();
        const past = (await queryPlanPage(pool, "pg-pages", { limit: 2, offset: 4 }))._unsafeUnwrap();

        expect(first.entries.map((e) => e.planId)).toEqual(["pln-00000c03", "pln-00000c02"]);
        expect(second.entries.map((e) => e.planId)).toEqual(["pln-00000c01"]);
        expect(past.entries).toEqual([]);
        expect([first.total, second.total, past.total]).toEqual([3, 3, 3]);
    });

    it("leaves the plans of a different analysis out of the entries, the total, and supersededBy", async () => {
        await seedPlan(pool, { planId: "pln-00000d01", analysisId: "pg-iso-1", createdAt: "2026-10-01T00:00:00.000Z" });
        await seedPlan(pool, { planId: "pln-00000d02", analysisId: "pg-iso-2", parentPlanId: "pln-00000d01", createdAt: "2026-10-02T00:00:00.000Z" });

        const page = (await queryPlanPage(pool, "pg-iso-1", { limit: 10, offset: 0 }))._unsafeUnwrap();

        expect(page.total).toBe(1);
        expect(page.entries).toMatchObject([{ planId: "pln-00000d01", supersededBy: null }]);
    });

    it("gives an empty page for an analysis with no plan", async () => {
        const page = (await queryPlanPage(pool, "pg-empty", { limit: 10, offset: 0 }))._unsafeUnwrap();

        expect(page).toEqual({ entries: [], total: 0 });
    });

    it("gives the same supersededBy as loadPlanRecord", async () => {
        await seedPlan(pool, { planId: "pln-00000e00", analysisId: "pg-bad", createdAt: "2026-10-01T00:00:00.000Z" });
        const at = "2026-10-02T00:00:00.000Z";
        await seedPlan(pool, { planId: "pln-00000e01", analysisId: "pg-bad", parentPlanId: "pln-00000e00", createdAt: at });
        await seedPlan(pool, { planId: "pln-00000e02", analysisId: "pg-bad", parentPlanId: "pln-00000e00", createdAt: at });

        const page = (await queryPlanPage(pool, "pg-bad", { limit: 10, offset: 0 }))._unsafeUnwrap();
        const record = (await loadPlanRecord(pool, "pln-00000e00", { analysisId: "pg-bad", viewer: "system" }))._unsafeUnwrap();

        expect(page.entries.find((e) => e.planId === "pln-00000e00")?.supersededBy).toBe("pln-00000e02");
        expect(record?.supersededBy).toBe("pln-00000e02");
    });

    it("sends two statements whatever the limit", async () => {
        for (let i = 0; i < 5; i += 1) {
            await seedPlan(pool, { planId: `pln-00000f0${i}`, analysisId: "pg-stmt", createdAt: `2026-10-0${i + 1}T00:00:00.000Z` });
        }
        const small = countingQuerier(pool);
        const large = countingQuerier(pool);

        (await queryPlanPage(small.querier, "pg-stmt", { limit: 1, offset: 0 }))._unsafeUnwrap();
        (await queryPlanPage(large.querier, "pg-stmt", { limit: 200, offset: 0 }))._unsafeUnwrap();

        expect(small.calls()).toBe(2);
        expect(large.calls()).toBe(2);
    });

    it("rides the error channel with the op on a driver failure", async () => {
        const rejecting: Querier = { query: () => Promise.reject(new Error("connection lost")) };

        const error = (await queryPlanPage(rejecting, "a1", { limit: 10, offset: 0 })).match(
            () => null,
            (failure) => failure,
        );

        expect(error).toMatchObject({ type: "query_failed", op: "plans.queryPlanPage" });
    });
});

describe("the plan and run indexes", () => {
    let pool: Pool;
    let drop: () => Promise<void>;

    beforeAll(async () => {
        ({ pool, drop } = await withSchema("plans_indexes"));
    });

    afterAll(async () => {
        await drop();
    });

    async function indexDefinition(name: string): Promise<string | undefined> {
        const { rows } = await pool.query<{ indexdef: string }>({
            text: "SELECT indexdef FROM pg_indexes WHERE schemaname = current_schema() AND indexname = $1",
            values: [name],
        });
        return rows[0]?.indexdef;
    }

    it("indexes the plans by their parent", async () => {
        const parentDef = await indexDefinition("idx_cortex_plans_parent");
        expect(parentDef !== undefined && PARENT_INDEX_DDL.test(parentDef)).toBe(true);
    });

    it("indexes the runs by analysis, plan, start time, and run id", async () => {
        const runsDef = await indexDefinition("idx_cortex_runs_plan");
        expect(runsDef !== undefined && RUNS_INDEX_DDL.test(runsDef)).toBe(true);
    });
});
