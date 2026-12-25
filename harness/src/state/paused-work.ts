/**
 * The rows of `cortex_paused_work`: one row for each workflow that waits in a pause. The workflow writes its row
 * before it waits and deletes it when the wait ends. A stop of the work deletes the rows of the work.
 *
 * `cortex_run_pauses` holds a record of each time that a run started to wait for a person. It stays after the wait.
 *
 * The topic tells the kinds of a row apart: `pause:` for a recorded pause, and `in-place:` for a wait in place, which
 * calls no function of DBOS. A write and a clear of a wait in place never touch the row of a recorded pause, because
 * the replay of that workflow comes back to it.
 */

import { okAsync, type ResultAsync } from "neverthrow";
import type { QueryConfig } from "pg";
import { z } from "zod";

import { ScopeSchema } from "../auth/scope.js";
import type { RunSession } from "../auth/types.js";
import type { AnalysisWorkKind, PauseCause, PauseWaiter, WorkKind } from "../contracts/chat-parts.js";
import { PauseCauseSchema, PauseWaiterSchema } from "../contracts/schemas/chat-parts.js";
import { withThreadSignalSql } from "../inbox/thread-events.js";
import { stripNulCharacters } from "../input-sanitization.js";
import { tryMutation, tryQuery, withTransaction, type Connectable, type DbError, type TransactionQuerier } from "../lib/db-result.js";
import { SERVICE_UNAVAILABLE } from "../lib/hooks.js";
import { ACTIVE_STATUSES } from "../runtime/workflow-status.js";
import type { Querier } from "./db.js";
import { lockRun } from "./runs.js";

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

/** The topic of a wait in place. Each other kind of row has another prefix. */
export type InPlaceTopic = `in-place:${string}`;

/** What a wait in place reads about itself. */
export type InPlaceRow = {
    readonly topic: InPlaceTopic;
    readonly state: "retrying" | "paused";
    /** ISO 8601. */
    readonly pausedAt: string;
    readonly cause: PauseCause;
    /** The message of a person to this topic. */
    readonly message?: "resume" | "hold";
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

const InPlaceRowSchema = z
    .object({
        topic: z.templateLiteral(["in-place:", z.string()]),
        state: z.enum(["retrying", "paused"]),
        paused_at: z.date(),
        // The wait must end also when the stored cause does not parse, thus a wrong value does not fail the read.
        cause: PauseCauseSchema.catch({ kind: "host", reason: SERVICE_UNAVAILABLE }),
        message: z.enum(["resume", "hold"]).nullable(),
    })
    .transform((row): InPlaceRow => ({
        topic: row.topic,
        state: row.state,
        pausedAt: row.paused_at.toISOString(),
        cause: row.cause,
        message: row.message ?? undefined,
    }));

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

/**
 * An `EXISTS` text: a live workflow of the work waits in a pause that no resume reached, thus the run credential of the
 * work is suspended. Each parameter is SQL text. `exceptWorkflowId` leaves out the row of one workflow.
 */
function suspendedSql({ workId, activeStatuses, exceptWorkflowId }: { workId: string; activeStatuses: string; exceptWorkflowId?: string }): string {
    // `DBOS.send` stores an idempotency key as `<key>::<destination>`, the key of a resume is the topic of its pause,
    // and `DBOS.recv` keeps the row of a consumed message. The key of a hold is `<topic>:hold`, thus it does not match.
    return `EXISTS (
                 SELECT FROM cortex_paused_work p
                 JOIN dbos.workflow_status w ON w.workflow_uuid = p.workflow_id AND w.status = ANY(${activeStatuses}::text[])
                 WHERE p.work_id = ${workId} AND p.state = 'paused' AND p.run_session IS NOT NULL
                   ${exceptWorkflowId === undefined ? "" : `AND p.workflow_id <> ${exceptWorkflowId}`}
                   AND NOT EXISTS (SELECT FROM dbos.notifications n WHERE n.message_uuid = p.topic || '::' || p.workflow_id)
             )`;
}

/**
 * The condition on a row of `cortex_runs` that makes it a paused run: it is `running`, and its credential is suspended.
 * A run whose workflows wait only in `retrying` is not paused, because time ends the wait.
 */
export function pausedRunSql(activeStatuses: string): string {
    return `cortex_runs.status = 'running' AND ${suspendedSql({ workId: "cortex_runs.run_id", activeStatuses })}`;
}

/** The insert of one row from `source`, which gives the values of {@link valuesOf} in the order of the columns. */
function insertSql(source: string): string {
    return `INSERT INTO cortex_paused_work (${COLUMNS}) ${source}`;
}

/** The insert of {@link insertSql}, which replaces the row that the workflow has. */
function upsertSql(source: string): string {
    return `${insertSql(source)}
             ON CONFLICT (workflow_id) DO UPDATE SET
               work_id = EXCLUDED.work_id, work_kind = EXCLUDED.work_kind, waiter = EXCLUDED.waiter, analysis_id = EXCLUDED.analysis_id,
               index_root_id = EXCLUDED.index_root_id, thread_id = EXCLUDED.thread_id, user_id = EXCLUDED.user_id, state = EXCLUDED.state, cause = EXCLUDED.cause, attempt = EXCLUDED.attempt,
               retry_at = EXCLUDED.retry_at, topic = EXCLUDED.topic, paused_at = EXCLUDED.paused_at,
               run_session = EXCLUDED.run_session`;
}

const PARAMETERS = "$1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15";

function valuesOf(record: PauseRecord): unknown[] {
    return [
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
    ];
}

const UPSERT_PAUSE_SQL = withThreadSignalSql(upsertSql(`VALUES (${PARAMETERS})`), "pause");

function upsertPause(q: Querier | TransactionQuerier, record: PauseRecord): Promise<unknown> {
    return q.query({ text: UPSERT_PAUSE_SQL, values: valuesOf(record) });
}

/**
 * Write the row of a waiting workflow. A workflow waits in one pause at a time, thus a new pause replaces its row.
 *
 * A pause of a run that waits for a person also writes a record in `cortex_run_pauses`, when no other workflow of the
 * run holds the credential suspended. A pause with no run session suspends no credential, and {@link suspendedSql} does
 * not count it, thus it writes no record. The lock of the run row makes the workflows of one run take turns, and the
 * insert is a later statement of a `READ COMMITTED` transaction, thus it reads the row of the workflow that had the lock
 * before.
 */
export function recordPause(pool: Querier & Connectable, record: PauseRecord): ResultAsync<void, DbError> {
    const { analysisId } = record;
    if (record.workKind !== "run" || record.state !== "paused" || analysisId === undefined || record.runSession === undefined) {
        return tryMutation("pausedWork.record", () => upsertPause(pool, record)).map(() => undefined);
    }
    return withTransaction(pool, "pausedWork.record", (client) =>
        tryMutation("pausedWork.record", async () => {
            await client.query("SET TRANSACTION ISOLATION LEVEL READ COMMITTED");
            await client.query("SET LOCAL lock_timeout = '10s'");
            const run = await client.query({
                text: "SELECT 1 FROM cortex_runs WHERE run_id = $1 AND analysis_id = $2 FOR NO KEY UPDATE",
                values: [record.workId, analysisId],
            });
            // The record references the row of its run, thus a run with no row, for example after a purge, gets none.
            if (run.rows.length > 0) {
                await client.query({
                    text: `INSERT INTO cortex_run_pauses (pause_id, run_id, analysis_id, cause)
                           SELECT $1::text, $2::text, $3::text, $4::text
                            WHERE NOT ${suspendedSql({ workId: "$2::text", activeStatuses: "$5", exceptWorkflowId: "$6" })}
                           ON CONFLICT (run_id, pause_id) DO NOTHING`,
                    values: [record.topic, record.workId, analysisId, record.cause.kind, ACTIVE_STATUSES, record.workflowId],
                });
            }
            await upsertPause(client, record);
        }),
    );
}

const IS_IN_PLACE_ROW = "starts_with(cortex_paused_work.topic, 'in-place:')";

/**
 * Write the row of a workflow that waits in place, and tell whether it wrote it. `seen` is the row that the caller read
 * before: the write changes an existing row only while the topic and the state of that row are still those of `seen`.
 * With no `seen` it only inserts. It writes nothing for a workflow that is not live.
 */
export function recordInPlaceWait(
    pool: Querier,
    record: PauseRecord & { readonly topic: InPlaceTopic },
    seen: Pick<InPlaceRow, "topic" | "state"> | undefined,
): ResultAsync<boolean, DbError> {
    // A stop cancels the workflow, then deletes its rows. `FOR SHARE` makes a cancel and this write run one after the
    // other: after the cancel, the read of the status gives no row, and before it, the delete of the stop sees this row.
    const liveWorkflow = `SELECT ${PARAMETERS} FROM dbos.workflow_status WHERE workflow_uuid = $1 AND status = ANY($16::text[]) FOR SHARE`;
    const change =
        seen === undefined
            ? `${insertSql(liveWorkflow)} ON CONFLICT (workflow_id) DO NOTHING`
            : `${upsertSql(liveWorkflow)} WHERE cortex_paused_work.topic = $17 AND cortex_paused_work.state = $18`;
    const values = [...valuesOf(record), ACTIVE_STATUSES, ...(seen === undefined ? [] : [seen.topic, seen.state])];
    // `withThreadSignalSql` gives one row for each signal, and a row with no thread sends none. The union adds one row
    // for each changed row.
    return tryMutation("pausedWork.recordInPlace", () => pool.query(`${withThreadSignalSql(change, "pause")} UNION ALL SELECT NULL FROM changed`, values)).map(
        ({ rowCount }) => (rowCount ?? 0) > 0,
    );
}

/**
 * Delete the row of a wait in place that ended, only while its topic is one of `topics`. A write can land and lose its
 * answer, thus a wait names the topic that it read and each topic that it wrote after that read. With no such row it
 * sends no signal.
 */
export function clearInPlaceWait(pool: Querier, wait: { readonly workflowId: string; readonly topics: readonly InPlaceTopic[] }): ResultAsync<void, DbError> {
    return tryMutation("pausedWork.clearInPlace", () =>
        pool.query(withThreadSignalSql("DELETE FROM cortex_paused_work WHERE workflow_id = $1 AND topic = ANY($2::text[])", "pause"), [
            wait.workflowId,
            wait.topics,
        ]),
    ).map(() => undefined);
}

/**
 * The row of the workflow itself, only while it is the row of a wait in place, with the message that a person sent to
 * it: `work.resume` or `work.hold`. A resume wins over a hold. A wait in place receives nothing, thus it reads the
 * message here.
 */
export function readInPlaceWait(pool: Querier, workflowId: string): ResultAsync<InPlaceRow | undefined, DbError> {
    return tryQuery("pausedWork.inPlaceWait", async () => {
        // `DBOS.send` stores an idempotency key as `<key>::<destination>`. The key of a resume is the topic of its wait,
        // and the key of a hold is `<topic>:hold`.
        const { rows } = await pool.query(
            `SELECT topic, state, paused_at, cause,
                    CASE WHEN EXISTS (SELECT FROM dbos.notifications WHERE message_uuid = cortex_paused_work.topic || '::' || $1) THEN 'resume'
                         WHEN EXISTS (SELECT FROM dbos.notifications WHERE message_uuid = cortex_paused_work.topic || ':hold::' || $1) THEN 'hold'
                    END AS message
             FROM cortex_paused_work WHERE workflow_id = $1 AND ${IS_IN_PLACE_ROW}`,
            [workflowId],
        );
        return rows[0] === undefined ? undefined : InPlaceRowSchema.parse(rows[0]);
    });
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
        const { rows } = await pool.query<RunCredentialState>(
            `SELECT EXISTS (
                 SELECT FROM dbos.workflow_status WHERE workflow_uuid = $1 AND status = ANY($3::text[])
             ) AS live, ${suspendedSql({ workId: "$2", activeStatuses: "$3" })} AS suspended`,
            [waiting.workflowId, waiting.workId, ACTIVE_STATUSES],
        );
        return { live: rows[0]?.live === true, suspended: rows[0]?.suspended === true };
    });
}

/** Whether the run is paused now. It takes no lock, thus only {@link endPausedRun} decides about the row. */
export function isRunPaused(pool: Querier, runId: string): ResultAsync<boolean, DbError> {
    return tryQuery("pausedWork.isRunPaused", async () => {
        const { rows } = await pool.query<{ paused: boolean }>(
            `SELECT EXISTS (SELECT FROM cortex_runs WHERE run_id = $1 AND ${pausedRunSql("$2")}) AS paused`,
            [runId, ACTIVE_STATUSES],
        );
        return rows[0]?.paused === true;
    });
}

/**
 * Set a paused run to `canceled` in the transaction of `client`, and tell whether it changed the row. The row stays
 * locked until that transaction ends. The test of the pause is a later statement than the lock, thus it reads the
 * messages of a resume that held the lock before.
 */
export function endPausedRun(
    client: TransactionQuerier,
    run: { readonly runId: string; readonly analysisId: string },
    reason: string,
): ResultAsync<boolean, DbError> {
    return lockRun(client, run).andThen((status) => {
        if (status !== "running") return okAsync(false);
        return tryMutation("pausedWork.endRun", async () => {
            const { rowCount } = await client.query({
                text: `UPDATE cortex_runs SET status = 'canceled', completed_at = $2, error = $3
                        WHERE run_id = $1 AND ${pausedRunSql("$4")}`,
                values: [run.runId, new Date().toISOString(), stripNulCharacters(reason), ACTIVE_STATUSES],
            });
            return (rowCount ?? 0) > 0;
        });
    });
}
