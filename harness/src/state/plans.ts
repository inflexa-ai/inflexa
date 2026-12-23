/**
 * `cortex_plans` operations — plan insert (minted id), upsert (caller id),
 * analysis-scoped lookup, and the lock of a launch.
 */

import { randomUUID } from "node:crypto";

import { PLAN_ID_RE } from "../contracts/schemas/chat-parts.js";

import type { ResultAsync } from "neverthrow";
import type { QueryConfig } from "pg";
import { z } from "zod";

import { tryMutation, tryQuery, withTransaction, type Connectable, type DbError, type TransactionQuerier } from "../lib/db-result.js";
import { ensureAnalysisState } from "./analyses.js";
import type { Querier } from "./db.js";

/**
 * What the plan reads of the pool: one row-reading query over concrete rows.
 * A real `Pool` and a `Querier`-typed caller satisfy it; a computed test fake
 * satisfies it directly, where the row-generic `Querier` refuses it.
 */
export type PlanRowQuerier = {
    query(queryTextOrConfig: string | QueryConfig, values?: unknown[]): Promise<{ rows: Record<string, unknown>[]; rowCount: number | null }>;
};

/**
 * `cortex_plans.plan_id` shape contract — `pln-` followed by 8 lowercase hex
 * chars. The chat trigger (`tools/execute-analysis.ts`) enforces the same regex on
 * its tool input; `upsertPlan` re-asserts it because it accepts a caller-derived
 * id rather than minting one. The shape itself is the `PLAN_ID_RE` home in
 * `contracts/schemas/chat-parts.ts`.
 */

export type InsertPlanInput = {
    analysisId: string;
    plan: unknown;
    parentPlanId?: string | null;
};

/**
 * Enforce tenant scope for a `parentPlanId`: the parent row must exist AND belong
 * to `analysisId`. Shared by {@link insertPlan} and {@link upsertPlan} — the
 * `cortex_plans` FK enforces existence only, not tenant scope, so without this a
 * plan could be parented under another analysis's plan.
 *
 * Both violations (parent missing / parent in another analysis) are control-flow
 * throws, NOT `DbError`: they short-circuit before the child INSERT, so the throw
 * surfaces verbatim above the Result boundary rather than riding the err channel
 * as a query failure. `label` scopes the driver-call telemetry to the caller.
 */
function checkParentScope(pool: Querier, parentPlanId: string, analysisId: string, label: string): ResultAsync<void, DbError> {
    return tryQuery(label, () =>
        pool.query<{ analysis_id: string }>({
            text: "SELECT analysis_id FROM cortex_plans WHERE plan_id = $1",
            values: [parentPlanId],
        }),
    ).map((parent) => {
        if ((parent.rowCount ?? 0) === 0) {
            throw new Error(`parent plan ${parentPlanId} not found`);
        }
        if (parent.rows[0]?.analysis_id !== analysisId) {
            throw new Error(`parent plan ${parentPlanId} belongs to a different analysis`);
        }
    });
}

/**
 * Run `write` in one transaction with the row of the analysis, which the plan needs for its foreign key. A purge of an
 * analysis with no plan makes that row and holds it, thus the write waits for the purge, and each lock wait of the
 * transaction fails after 10 s. The transaction is `READ COMMITTED`, thus a plan that a different writer committed after
 * the first statement is no serialization failure on a host with a stricter default.
 */
function withAnalysisRow<T>(
    pool: Connectable,
    op: string,
    analysisId: string,
    write: (client: TransactionQuerier) => ResultAsync<T, DbError>,
): ResultAsync<T, DbError> {
    return withTransaction(pool, op, (client) =>
        tryQuery(op, async () => {
            await client.query("SET TRANSACTION ISOLATION LEVEL READ COMMITTED");
            await client.query("SET LOCAL lock_timeout = '10s'");
        })
            .andThen(() => ensureAnalysisState(client, analysisId))
            .andThen(() => write(client)),
    );
}

/**
 * Insert a plan and return the generated planId.
 * Validates that parentPlanId (if set) belongs to the same analysis —
 * the FK alone only enforces existence, not tenant scope.
 *
 * The tenant-scope checks (parent missing / parent belongs to another
 * analysis) are control-flow throws, NOT `DbError`: they short-circuit the
 * chain by throwing before any driver call, so `tryQuery` never captures them
 * as a query failure and they surface verbatim to the caller.
 */
export function insertPlan(pool: Querier & Connectable, input: InsertPlanInput): ResultAsync<string, DbError> {
    const insert = (client: TransactionQuerier): ResultAsync<string, DbError> => {
        const planId = `pln-${randomUUID().slice(0, 8)}`;
        const now = new Date().toISOString();
        return tryMutation("plans.insertPlan", async () => {
            await client.query({
                text: `INSERT INTO cortex_plans
              (plan_id, analysis_id, plan, parent_plan_id, created_at)
              VALUES ($1, $2, $3, $4, $5)`,
                values: [planId, input.analysisId, JSON.stringify(input.plan), input.parentPlanId ?? null, now],
            });
            return planId;
        });
    };

    const run = (): ResultAsync<string, DbError> => withAnalysisRow(pool, "plans.insertPlan", input.analysisId, insert);

    if (!input.parentPlanId) return run();
    return checkParentScope(pool, input.parentPlanId, input.analysisId, "plans.insertPlan.parentScope").andThen(run);
}

export type UpsertPlanInput = {
    /** Caller-derived id — must match the `pln-<8hex>` contract. */
    planId: string;
    analysisId: string;
    plan: unknown;
    parentPlanId?: string | null;
};

/**
 * Insert a plan under a caller-supplied id, or no-op if that id already exists
 * (`ON CONFLICT (plan_id) DO NOTHING`). Unlike {@link insertPlan}, the id is
 * given by the caller — used when the id is derived deterministically (e.g. a
 * content hash) so that re-running the same plan is idempotent rather than
 * minting a fresh row every time.
 *
 * Re-upserting an existing planId is a success no-op: exactly one row survives.
 * The same parent-scope check as `insertPlan` applies (parent must belong to
 * the same analysis) and is a control-flow throw, not a `DbError`.
 *
 * An id off the `pln-<8hex>` shape is a caller/contract error, not a storage
 * failure: it throws synchronously before any driver call, surfacing verbatim
 * above the Result boundary rather than riding the err channel as a `DbError`
 * (mirroring the parent-scope violations, which throw before the INSERT).
 */
export function upsertPlan(pool: Querier & Connectable, input: UpsertPlanInput): ResultAsync<void, DbError> {
    if (!PLAN_ID_RE.test(input.planId)) {
        throw new Error(`upsertPlan: invalid plan id "${input.planId}" — expected the pln-<8hex> shape`);
    }

    const upsert = (client: TransactionQuerier): ResultAsync<void, DbError> => {
        const now = new Date().toISOString();
        return tryMutation("plans.upsertPlan", async () => {
            await client.query({
                text: `INSERT INTO cortex_plans
              (plan_id, analysis_id, plan, parent_plan_id, created_at)
              VALUES ($1, $2, $3, $4, $5)
              ON CONFLICT (plan_id) DO NOTHING`,
                values: [input.planId, input.analysisId, JSON.stringify(input.plan), input.parentPlanId ?? null, now],
            });
        });
    };

    const run = (): ResultAsync<void, DbError> => withAnalysisRow(pool, "plans.upsertPlan", input.analysisId, upsert);

    if (!input.parentPlanId) return run();
    return checkParentScope(pool, input.parentPlanId, input.analysisId, "plans.upsertPlan.parentScope").andThen(run);
}

/**
 * Analysis-scoped plan lookup. Returns `ok(null)` for unknown planIds OR
 * for planIds that belong to a different analysis — indistinguishable
 * to the caller, which is the multi-tenancy invariant. Absence is NOT an
 * error.
 */
export function loadPlan(pool: Querier, planId: string, opts: { analysisId: string }): ResultAsync<unknown, DbError> {
    return tryQuery("plans.loadPlan", async () => {
        const result = await pool.query<{ plan: unknown }>({
            text: `SELECT plan FROM cortex_plans
             WHERE plan_id = $1 AND analysis_id = $2`,
            values: [planId, opts.analysisId],
        });
        return result.rows[0]?.plan ?? null;
    });
}

/**
 * Lock the row of the analysis with `FOR SHARE`, as the first statement of the transaction of `client`, thus a purge of
 * the analysis does not run beside that transaction. An analysis with no row gets no lock.
 *
 * The transaction is `READ COMMITTED`, thus a later statement reads the run that the holder before it committed, also on
 * a host with a stricter default. A transaction of a dead connection can hold a lock, thus each lock wait of the rest of
 * the transaction fails after 10 s.
 */
export function lockAnalysis(client: TransactionQuerier, analysisId: string): ResultAsync<void, DbError> {
    return tryQuery("plans.lockAnalysis", async () => {
        await client.query("SET TRANSACTION ISOLATION LEVEL READ COMMITTED");
        await client.query("SET LOCAL lock_timeout = '10s'");
        await client.query({ text: "SELECT 1 FROM cortex_analysis_state WHERE analysis_id = $1 FOR SHARE", values: [analysisId] });
    });
}

/**
 * Take the locks of a launch of the plan, as the first statements of the transaction of `client`. The locks last until
 * that transaction ends: the lock of {@link lockAnalysis}, `FOR SHARE` on the thread, thus an archive of the thread
 * waits, and `FOR NO KEY UPDATE` on the plan, thus the launches of one plan are serial. `threadIsLive: false` says that
 * the analysis has no live thread of the person under that id, and then the thread and the plan are not locked.
 * `planExists: false` says that the lock of the plan found no row. It is also false when the thread is not live, because
 * the plan is not read then.
 *
 * The row of the analysis is the first data access, the same as in the purge, thus a launch holds no row that a purge
 * deletes while it waits for that purge. `FOR NO KEY UPDATE` does not block an insert with a foreign key to the plan.
 */
export function lockForLaunch(
    client: TransactionQuerier,
    opts: { analysisId: string; planId: string; thread?: { threadId: string; userId: string } },
): ResultAsync<{ readonly threadIsLive: boolean; readonly planExists: boolean }, DbError> {
    return lockAnalysis(client, opts.analysisId).andThen(() =>
        tryQuery("plans.lockForLaunch", async () => {
            if (opts.thread !== undefined) {
                const { rows } = await client.query({
                    text: `SELECT 1 FROM cortex_analysis_threads
                            WHERE thread_id = $1 AND analysis_id = $2 AND user_id = $3 AND deleted_at IS NULL FOR SHARE`,
                    values: [opts.thread.threadId, opts.analysisId, opts.thread.userId],
                });
                if (rows.length === 0) return { threadIsLive: false, planExists: false };
            }
            const plan = await client.query({
                text: "SELECT 1 FROM cortex_plans WHERE plan_id = $1 AND analysis_id = $2 FOR NO KEY UPDATE",
                values: [opts.planId, opts.analysisId],
            });
            return { threadIsLive: true, planExists: plan.rows.length > 0 };
        }),
    );
}

/** A stored plan with its lineage, as {@link loadPlanRecord} reads it. */
export type PlanRecord = {
    planId: string;
    /** The stored document, as the store holds it. A reader parses it. */
    plan: unknown;
    parentPlanId: string | null;
    /** The newest plan of the same analysis that names this plan as its parent. */
    supersededBy: string | null;
    createdAt: string;
};

/** The `cortex_plans` row of {@link loadPlanRecord}, as the SELECT returns it. */
const PlanRecordRowSchema = z.object({
    plan: z.json(),
    parent_plan_id: z.string().nullable(),
    created_at: z.string(),
    superseded_by: z.string().nullable(),
});

/**
 * The `superseded_by` column of a plan read: the newest plan of the same analysis that names the plan as its parent.
 * The text refers to the plan row of the outer query as `p`.
 */
const SUPERSEDED_BY_SQL = `(SELECT c.plan_id FROM cortex_plans c
                       WHERE c.parent_plan_id = p.plan_id AND c.analysis_id = p.analysis_id
                       ORDER BY c.created_at DESC, c.plan_id DESC LIMIT 1) AS superseded_by`;

/**
 * Analysis-scoped read of one plan with its parent and the newest plan that
 * replaced it, in one statement. Returns `ok(null)` for an unknown planId OR a
 * planId of a different analysis, as {@link loadPlan} does.
 *
 * `created_at` is ISO 8601 text, thus the text order is the time order; the plan
 * id breaks a tie so that the answer is stable.
 */
export function loadPlanRecord(pool: PlanRowQuerier, planId: string, opts: { analysisId: string }): ResultAsync<PlanRecord | null, DbError> {
    return tryQuery("plans.loadPlanRecord", async () => {
        const result = await pool.query({
            text: `SELECT p.plan, p.parent_plan_id, p.created_at,
                     ${SUPERSEDED_BY_SQL}
                FROM cortex_plans p
               WHERE p.plan_id = $1 AND p.analysis_id = $2`,
            values: [planId, opts.analysisId],
        });
        const raw = result.rows[0];
        if (!raw) return null;
        const row = PlanRecordRowSchema.parse(raw);
        return { planId, plan: row.plan, parentPlanId: row.parent_plan_id, supersededBy: row.superseded_by, createdAt: row.created_at };
    });
}

/** One plan of {@link queryPlanPage}. */
export type PlanPageEntry = {
    planId: string;
    createdAt: string;
    /** The `title` of the stored document when it is a string, as the document holds it, else `null`. */
    title: string | null;
    parentPlanId: string | null;
    /** The newest plan of the same analysis that names this plan as its parent. */
    supersededBy: string | null;
    /** The newest run of the plan, in the order of {@link queryRunIdsByPlan}, or `null` for a plan with no run. */
    newestRunId: string | null;
};

/** One page of the plans of an analysis, and the exact count of them. */
export type PlanPage = {
    entries: PlanPageEntry[];
    total: number;
};

const PlanPageRowSchema = z.object({
    plan_id: z.string(),
    created_at: z.string(),
    title: z.string().nullable(),
    parent_plan_id: z.string().nullable(),
    superseded_by: z.string().nullable(),
    newest_run_id: z.string().nullable(),
});

/**
 * One page of the plans of an analysis, newest first, in two statements: the count of the plans and the page. The
 * count is a separate statement because a page past the end has no row to carry it. The order is the one of
 * `supersededBy`: the creation time, then the highest plan id. The page gives the title of the document, not the
 * document, because a page holds up to 200 plans.
 */
export function queryPlanPage(pool: Querier, analysisId: string, opts: { limit: number; offset: number }): ResultAsync<PlanPage, DbError> {
    return tryQuery("plans.queryPlanPage", async () => {
        const countResult = await pool.query<{ total: number }>({
            text: "SELECT COUNT(*)::int AS total FROM cortex_plans WHERE analysis_id = $1",
            values: [analysisId],
        });
        const rowsResult = await pool.query({
            text: `SELECT p.plan_id, p.created_at, p.parent_plan_id,
                     CASE WHEN jsonb_typeof(p.plan->'title') = 'string' THEN p.plan->>'title' END AS title,
                     ${SUPERSEDED_BY_SQL},
                     (SELECT r.run_id FROM cortex_runs r
                       WHERE r.analysis_id = p.analysis_id AND r.plan_id = p.plan_id
                       ORDER BY r.started_at DESC, r.run_id DESC LIMIT 1) AS newest_run_id
                FROM cortex_plans p
               WHERE p.analysis_id = $1
               ORDER BY p.created_at DESC, p.plan_id DESC
               LIMIT $2 OFFSET $3`,
            values: [analysisId, opts.limit, opts.offset],
        });
        return {
            entries: rowsResult.rows.map((raw) => {
                const row = PlanPageRowSchema.parse(raw);
                return {
                    planId: row.plan_id,
                    createdAt: row.created_at,
                    title: row.title,
                    parentPlanId: row.parent_plan_id,
                    supersededBy: row.superseded_by,
                    newestRunId: row.newest_run_id,
                };
            }),
            total: countResult.rows[0]?.total ?? 0,
        };
    });
}
