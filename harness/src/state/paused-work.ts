/**
 * The rows of `cortex_paused_work`: one row for each workflow that waits in a pause. The workflow writes its row
 * before it waits and deletes it when the wait ends. A stop of the work deletes the rows of the work.
 */

import { okAsync, type ResultAsync } from "neverthrow";
import type { QueryConfig } from "pg";
import { z } from "zod";

import { ScopeSchema } from "../auth/scope.js";
import type { RunSession } from "../auth/types.js";
import type { AnalysisWorkKind, PauseCause, PauseWaiter, WorkKind } from "../contracts/chat-parts.js";
import { PauseCauseSchema, PauseWaiterSchema } from "../contracts/schemas/chat-parts.js";
import { withThreadSignalSql } from "../inbox/thread-events.js";
import { tryMutation, tryQuery, type DbError, type TransactionQuerier } from "../lib/db-result.js";
import { ACTIVE_STATUSES } from "../runtime/workflow-status.js";
import type { Querier } from "./db.js";

/** The owner of a paused workflow: an analysis, or an index root whose profile waits. */
export type PauseOwner = { readonly analysisId: string; readonly indexRootId?: undefined } | { readonly indexRootId: string; readonly analysisId?: undefined };

/** One waiting workflow, as its row records it. */
export type PauseRecord = PauseOwner & {
    readonly workflowId: string;
    readonly workId: string;
    readonly workKind: WorkKind;
    /** What waits. Absent for a row that a wait wrote before the waiter was recorded. */
    readonly waiter?: PauseWaiter;
    readonly threadId?: string;
    /** The user id of the person of the work. `null`: a row that a wait wrote before the column, or work with no person. */
    readonly userId: string | null;
    readonly state: "retrying" | "paused";
    readonly cause: PauseCause;
    /** The count of timer retries before this wait. */
    readonly attempt: number;
    /** ISO 8601. Present for the state `retrying` only. */
    readonly retryAt?: string;
    /** The topic that the message of a resume goes to. */
    readonly topic: string;
    /** ISO 8601. */
    readonly pausedAt: string;
    /** The run session of the workflow, for a run and a profile. A resume renews the run credential from it. */
    readonly runSession?: RunSession;
};

/** A paused workflow of an analysis. Only these rows reach a list of the work of an analysis. */
export type AnalysisPauseRecord = Extract<PauseRecord, { readonly analysisId: string }> & { readonly workKind: AnalysisWorkKind };

/** The owner of a pause, with no field of the other owner, thus a writer can pass an owner that it holds in a wider value. */
export function pauseOwnerOf(owner: PauseOwner): PauseOwner {
    return owner.analysisId !== undefined ? { analysisId: owner.analysisId } : { indexRootId: owner.indexRootId };
}

const PauseRowSchema = z.object({
    workflow_id: z.string(),
    work_id: z.string(),
    work_kind: z.enum(["turn", "run", "profile"]),
    waiter: PauseWaiterSchema.nullable(),
    analysis_id: z.string().nullable(),
    index_root_id: z.string().nullable(),
    thread_id: z.string().nullable(),
    user_id: z.string().nullable(),
    state: z.enum(["retrying", "paused"]),
    cause: PauseCauseSchema,
    attempt: z.number(),
    retry_at: z.date().nullable(),
    topic: z.string(),
    paused_at: z.date(),
    run_session: z
        .object({
            identity: z.object({ user: z.string(), org: z.string().default("") }),
            scope: ScopeSchema,
            provenance: z.object({ agentId: z.string(), callPath: z.array(z.string()) }),
            runFrame: z.object({ runId: z.string(), stepId: z.string().optional() }),
            // The harness never reads the opaque `auth`: the row holds the JSON that the workflow wrote from its own
            // `RunSession`, and the realization of the host downcasts it.
            auth: z.record(z.string(), z.json()),
        })
        .nullable(),
});

/**
 * The row-reading surface of the reads: one query whose rows the row schema types. A computed test fake satisfies
 * it directly, where the row-generic of `Querier` cannot be implemented by a fake that computes its rows.
 */
export type PauseRowQuerier = {
    query(queryTextOrConfig: string | QueryConfig, values?: unknown[]): Promise<{ rows: Record<string, unknown>[]; rowCount: number | null }>;
};

const COLUMNS =
    "workflow_id, work_id, work_kind, waiter, analysis_id, index_root_id, thread_id, user_id, state, cause, attempt, retry_at, topic, paused_at, run_session";

type PauseRow = z.infer<typeof PauseRowSchema>;

/** The owner of a row. The check of the table gives each row one owner. */
function ownerOfRow(row: PauseRow): PauseOwner {
    if (row.analysis_id !== null) return { analysisId: row.analysis_id };
    if (row.index_root_id !== null) return { indexRootId: row.index_root_id };
    throw new Error(`the pause of the workflow ${row.workflow_id} names no analysis and no index root`);
}

function fieldsOf(parsed: PauseRow): Omit<AnalysisPauseRecord, "analysisId" | "indexRootId" | "workKind"> {
    return {
        workflowId: parsed.workflow_id,
        workId: parsed.work_id,
        waiter: parsed.waiter ?? undefined,
        threadId: parsed.thread_id ?? undefined,
        userId: parsed.user_id,
        state: parsed.state,
        cause: parsed.cause,
        attempt: parsed.attempt,
        retryAt: parsed.retry_at?.toISOString(),
        topic: parsed.topic,
        pausedAt: parsed.paused_at.toISOString(),
        runSession: parsed.run_session ?? undefined,
    };
}

function recordOf(row: unknown): PauseRecord {
    const parsed = PauseRowSchema.parse(row);
    return { ...fieldsOf(parsed), workKind: parsed.work_kind, ...ownerOfRow(parsed) };
}

function analysisRecordOf(row: unknown): AnalysisPauseRecord {
    const parsed = PauseRowSchema.parse(row);
    if (parsed.analysis_id === null || parsed.work_kind === "profile") {
        throw new Error(`the pause of the workflow ${parsed.workflow_id} is no work of an analysis`);
    }
    return { ...fieldsOf(parsed), workKind: parsed.work_kind, analysisId: parsed.analysis_id };
}

/** Write the row of a waiting workflow. A workflow waits in one pause at a time, thus a new pause replaces its row. */
export function recordPause(pool: Querier, record: PauseRecord): ResultAsync<void, DbError> {
    return tryMutation("pausedWork.record", () =>
        pool.query(
            withThreadSignalSql(
                `INSERT INTO cortex_paused_work (${COLUMNS})
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
                 ON CONFLICT (workflow_id) DO UPDATE SET
                   work_id = EXCLUDED.work_id, work_kind = EXCLUDED.work_kind, waiter = EXCLUDED.waiter, analysis_id = EXCLUDED.analysis_id,
                   index_root_id = EXCLUDED.index_root_id, thread_id = EXCLUDED.thread_id, user_id = EXCLUDED.user_id, state = EXCLUDED.state, cause = EXCLUDED.cause, attempt = EXCLUDED.attempt,
                   retry_at = EXCLUDED.retry_at, topic = EXCLUDED.topic, paused_at = EXCLUDED.paused_at,
                   run_session = EXCLUDED.run_session`,
                "pause",
            ),
            [
                record.workflowId,
                record.workId,
                record.workKind,
                record.waiter === undefined ? null : JSON.stringify(record.waiter),
                record.analysisId ?? null,
                record.indexRootId ?? null,
                record.threadId ?? null,
                record.userId,
                record.state,
                JSON.stringify(record.cause),
                record.attempt,
                record.retryAt ?? null,
                record.topic,
                record.pausedAt,
                record.runSession === undefined ? null : JSON.stringify(record.runSession),
            ],
        ),
    ).map(() => undefined);
}

/** Delete the row of a workflow whose wait ended. A second delete changes nothing. */
export function clearPause(pool: Querier, workflowId: string): ResultAsync<void, DbError> {
    return tryMutation("pausedWork.clear", () =>
        pool.query(withThreadSignalSql("DELETE FROM cortex_paused_work WHERE workflow_id = $1", "pause"), [workflowId]),
    ).map(() => undefined);
}

/** Delete the rows of workflows that no longer wait, in one statement. */
export function clearPauses(pool: Querier, workflowIds: readonly string[]): ResultAsync<void, DbError> {
    return tryMutation("pausedWork.clearMany", () =>
        pool.query(withThreadSignalSql("DELETE FROM cortex_paused_work WHERE workflow_id = ANY($1)", "pause"), [workflowIds]),
    ).map(() => undefined);
}

/** Delete the rows of each workflow of the work, for a stop of the work. */
export function clearPausesOfWork(pool: Querier, workId: string): ResultAsync<void, DbError> {
    return tryMutation("pausedWork.clearWork", () =>
        pool.query(withThreadSignalSql("DELETE FROM cortex_paused_work WHERE work_id = $1", "pause"), [workId]),
    ).map(() => undefined);
}

/** Delete each paused-work row whose `work_id` is in `workIds`, in one statement. An empty list sends no statement. */
export function clearPausesOfWorks(pool: Querier | TransactionQuerier, workIds: readonly string[]): ResultAsync<void, DbError> {
    if (workIds.length === 0) return okAsync(undefined);
    return tryMutation("pausedWork.clearWorks", () =>
        pool.query(withThreadSignalSql("DELETE FROM cortex_paused_work WHERE work_id = ANY($1::text[])", "pause"), [[...workIds]]),
    ).map(() => undefined);
}

/**
 * The rows of the paused work of an analysis, or of each analysis when `analysisId` is absent. The oldest pause is
 * first. A row of an index root is no work of an analysis, thus no list holds it.
 */
export function queryPauses(pool: PauseRowQuerier, analysisId?: string): ResultAsync<AnalysisPauseRecord[], DbError> {
    return tryQuery("pausedWork.list", async () => {
        const { rows } = await pool.query(
            `SELECT ${COLUMNS} FROM cortex_paused_work WHERE analysis_id IS NOT NULL AND ($1::text IS NULL OR analysis_id = $1) ORDER BY paused_at, workflow_id`,
            [analysisId ?? null],
        );
        return rows.map(analysisRecordOf);
    });
}

/** The rows of the waiting workflows of one work of an analysis or of an index root. */
export function queryPausesOfWork(pool: PauseRowQuerier, owner: PauseOwner, workId: string): ResultAsync<PauseRecord[], DbError> {
    return tryQuery("pausedWork.ofWork", async () => {
        const { rows } = await pool.query(
            `SELECT ${COLUMNS} FROM cortex_paused_work WHERE work_id = $3 AND (analysis_id = $1 OR index_root_id = $2) ORDER BY workflow_id`,
            [owner.analysisId ?? null, owner.indexRootId ?? null, workId],
        );
        return rows.map(recordOf);
    });
}

export type RunCredentialState = {
    /** The waiting workflow itself has a status of `ACTIVE_STATUSES`. A workflow with no status row is not live. */
    readonly live: boolean;
    /** A live workflow of the work waits in a pause that no resume reached. */
    readonly suspended: boolean;
};

/**
 * What a waiting workflow reads about itself and about the run credential of its work, in one statement. `suspended`
 * asks for the work and not for one workflow, because one credential serves each workflow of a run. Thus `live` asks
 * for the waiting workflow: it can be canceled alone while a sibling keeps the credential suspended.
 */
export function readRunCredentialState(
    pool: Querier,
    waiting: { readonly workflowId: string; readonly workId: string },
): ResultAsync<RunCredentialState, DbError> {
    return tryQuery("pausedWork.credentialState", async () => {
        // `DBOS.send` stores an idempotency key as `<key>::<destination>`, the key of a resume is the topic of its pause,
        // and `DBOS.recv` keeps the row of a consumed message. The key of a hold is `<topic>:hold`, thus it does not match.
        const { rows } = await pool.query<RunCredentialState>(
            `SELECT EXISTS (
                 SELECT FROM dbos.workflow_status WHERE workflow_uuid = $1 AND status = ANY($3::text[])
             ) AS live, EXISTS (
                 SELECT FROM cortex_paused_work p
                 JOIN dbos.workflow_status w ON w.workflow_uuid = p.workflow_id AND w.status = ANY($3::text[])
                 WHERE p.work_id = $2 AND p.state = 'paused' AND p.run_session IS NOT NULL
                   AND NOT EXISTS (SELECT FROM dbos.notifications n WHERE n.message_uuid = p.topic || '::' || p.workflow_id)
             ) AS suspended`,
            [waiting.workflowId, waiting.workId, ACTIVE_STATUSES],
        );
        return { live: rows[0]?.live === true, suspended: rows[0]?.suspended === true };
    });
}
