/**
 * The kept provenance facts: the rows of `cortex_prov_events`, one for each fact, and the ids of the purged analyses in
 * `cortex_purged_analyses`. No other module reads or writes these tables, and no code deletes a row: the facts are the only
 * memory of the numbers and of the event ids, also after a purge of the analysis, and a refusal can look for the id of the
 * analysis at any later time.
 *
 * A fact is in one of these states. The checks of the table permit no other one.
 *
 * - no number: the fact is stored, and {@link numberProvEvents} did not see it yet
 * - it waits: it has its number, and the log does not have it
 * - it is sent: the log has it, and only a row that became a gap still has a content, until a purge of the analysis
 */

import { okAsync, type ResultAsync } from "neverthrow";
import { escapeLiteral } from "pg";

import { tryMutation, tryQuery, type DbError, type TransactionQuerier } from "../lib/db-result.js";
import { isUuid } from "../lib/uuid.js";
import type { Querier } from "./db.js";

/** The first key of the lock of an analysis. The second key is the hash of its id. */
const ANALYSIS_LOCK_SPACE = 6_402_817;

function uuidLiteral(id: string): string {
    return `${escapeLiteral(id)}::uuid`;
}

/**
 * The message that runs the statements. Each lock wait fails after 10 s.
 *
 * One message with no parameter is one transaction, and the server ends it with no other message. With `BEGIN` and `COMMIT` in
 * messages of their own, a host that is lost between them leaves the rows locked, and each insert of one of their event ids
 * then waits with no limit.
 *
 * The level is `READ COMMITTED` also on a host with a stricter default. Thus each statement has a new snapshot, and one that
 * waited for a change of its rows does not fail.
 */
function messageOf(...statements: readonly string[]): string {
    return ["SET TRANSACTION ISOLATION LEVEL READ COMMITTED", "SET LOCAL lock_timeout = '10s'", ...statements].join(";\n");
}

/**
 * The message that runs `statement` with the lock of the analysis. The lock is a statement of its own: the snapshot of
 * `statement` must be newer than the lock, else it can miss the last number or the purge that the lock waited for.
 */
function withLockOf(analysisId: string, statement: string): string {
    return messageOf(`SELECT pg_advisory_xact_lock(${String(ANALYSIS_LOCK_SPACE)}, uuid_hash(${uuidLiteral(analysisId)}))`, statement);
}

/** A fact to keep. It has a content (`delta`), or the reason why it has none (`gap`). */
export type ProvEventRow = {
    /** A UUID. The table refuses each other id. */
    readonly analysisId: string;
    readonly eventId: string;
    readonly scope: string;
    /** JSON text. */
    readonly delta: string | null;
    readonly gap: string | null;
};

/** A fact that the log does not have. One of `delta` and `gap` is `null`. */
export type WaitingProvEvent = {
    readonly analysisId: string;
    readonly eventId: string;
    readonly seq: string;
    readonly scope: string;
    readonly ord: number;
    /** `null` for each gap, also for one whose content the table keeps: the log gets no content of a gap. */
    readonly delta: string | null;
    readonly gap: string | null;
};

/**
 * Keep the facts, in the order of the list, and give the count of the new ones. An event id that the analysis has already
 * keeps its first row, also inside the list. The insert waits for each open transaction that holds one of the event ids.
 */
export function insertProvEvents(q: Querier, rows: readonly ProvEventRow[]): ResultAsync<number, DbError> {
    return tryMutation("provEvents.insert", async () => {
        const { rowCount } = await q.query({
            text: `INSERT INTO cortex_prov_events (analysis_id, event_id, scope, delta, gap)
                   SELECT r.analysis_id, r.event_id, r.scope, r.delta, r.gap
                   FROM unnest($1::uuid[], $2::text[], $3::text[], $4::text[], $5::text[])
                          WITH ORDINALITY AS r(analysis_id, event_id, scope, delta, gap, place)
                   ORDER BY r.place
                   ON CONFLICT (analysis_id, event_id) DO NOTHING`,
            values: [
                rows.map((row) => row.analysisId),
                rows.map((row) => row.eventId),
                rows.map((row) => row.scope),
                rows.map((row) => row.delta),
                rows.map((row) => row.gap),
            ],
        });
        return rowCount ?? 0;
    });
}

/**
 * Give each committed row with no number the next number of its scope, in the order of `seq`. A row that commits later gets
 * its number at the next call, thus a rollback leaves no hole. The numbers commit on their own, thus `q` must have no open
 * transaction. Each lock wait fails after 10 s, and the call then gives no number.
 */
export function numberProvEvents(q: Querier, analysisId: string): ResultAsync<void, DbError> {
    return tryQuery("provEvents.findUnnumbered", async () => {
        const { rows } = await q.query({
            text: "SELECT FROM cortex_prov_events WHERE analysis_id = $1 AND ord IS NULL LIMIT 1",
            values: [analysisId],
        });
        return rows.length > 0;
    }).andThen((found) => {
        if (!found) return okAsync(undefined);
        const id = uuidLiteral(analysisId);
        return tryMutation("provEvents.number", async () => {
            // `max` runs one time for each scope, as a read of the last number of the scope in the unique key.
            const statement = `WITH fresh AS (
                    SELECT event_id, scope, row_number() OVER (PARTITION BY scope ORDER BY seq) AS place
                    FROM cortex_prov_events
                    WHERE analysis_id = ${id} AND ord IS NULL
                ), scopes AS MATERIALIZED (
                    SELECT s.scope, coalesce((SELECT max(e.ord) FROM cortex_prov_events e WHERE e.analysis_id = ${id} AND e.scope = s.scope), -1) AS last
                    FROM (SELECT DISTINCT scope FROM fresh) AS s
                )
                UPDATE cortex_prov_events e SET ord = scopes.last + fresh.place
                FROM fresh JOIN scopes ON scopes.scope = fresh.scope
                WHERE e.analysis_id = ${id} AND e.event_id = fresh.event_id`;
            await q.query(withLockOf(analysisId, statement));
        });
    });
}

/**
 * The next page of the numbered facts of an analysis that the log does not have, after `afterSeq` (`"0"` for the first
 * page), in the order of `seq`. A page has at most `limit.rows` rows and `limit.bytes` bytes of `delta`, or one row.
 */
export function readWaitingProvEvents(
    q: Querier,
    analysisId: string,
    afterSeq: string,
    limit: { readonly rows: number; readonly bytes: number },
): ResultAsync<WaitingProvEvent[], DbError> {
    return tryQuery("provEvents.readWaiting", async () => {
        const { rows } = await q.query<WaitingProvEvent>({
            // `octet_length` reads the size of a large text from its TOAST pointer, thus only a row of the page pays for its text.
            text: `SELECT analysis_id AS "analysisId", event_id AS "eventId", seq::text AS seq, scope, ord, delta, gap
                   FROM (SELECT next.*, row_number() OVER sent AS place, sum(coalesce(octet_length(delta), 0)) OVER sent AS bytes
                         FROM (SELECT analysis_id, event_id, seq, scope, ord, CASE WHEN gap IS NULL THEN delta END AS delta, gap
                               FROM cortex_prov_events
                               WHERE analysis_id = $1 AND appended_at IS NULL AND ord IS NOT NULL AND seq > $2::bigint
                               ORDER BY seq LIMIT $3) AS next
                         WINDOW sent AS (ORDER BY seq ROWS UNBOUNDED PRECEDING)) AS page
                   WHERE place = 1 OR bytes <= $4::bigint
                   ORDER BY page.seq`,
            values: [analysisId, afterSeq, limit.rows, limit.bytes],
        });
        return rows;
    });
}

/**
 * Make a gap of a fact, and give the reason that the row has now: the first reason stays. The content stays too, because
 * the row is its only copy, but a purged analysis keeps no content of a gap. `undefined` says that the row is no gap, because
 * another process sent its content and the log has it. The change commits on its own, thus `q` must have no open transaction.
 * Each lock wait fails after 10 s, and the row then stays as it was.
 */
export function turnProvEventIntoGap(q: Querier, analysisId: string, eventId: string, reason: string): ResultAsync<string | undefined, DbError> {
    const id = uuidLiteral(analysisId);
    return tryMutation("provEvents.turnIntoGap", async () => {
        const statement = `UPDATE cortex_prov_events
            SET gap = CASE WHEN appended_at IS NULL THEN coalesce(gap, ${escapeLiteral(reason)}) ELSE gap END,
                delta = CASE WHEN NOT EXISTS (SELECT FROM cortex_purged_analyses WHERE analysis_id = ${id}) THEN delta END
            WHERE analysis_id = ${id} AND event_id = ${escapeLiteral(eventId)}
            RETURNING gap`;
        const answer = await q.query<{ gap: string | null }>(withLockOf(analysisId, statement));
        // The driver gives a list with one result for each statement of the message, and its types do not say so.
        return [answer].flat().at(-1)?.rows[0]?.gap ?? undefined;
    });
}

/**
 * The part of a purge in this table, as the last step of its transaction: remember the id of the analysis, and empty the
 * content of each gap. The rows stay, with their names, numbers, and reasons. A fact that waits is no part of the purge: it
 * keeps its content, and it goes to the permanent log of the host. When the log refuses it, {@link turnProvEventIntoGap}
 * finds the id and empties the content.
 *
 * The transaction must be `READ COMMITTED`: after a query at another level, the server refuses the step. No delete can come
 * after this step, because an act that waits for a row of the purge can hold a row that such a delete needs, and the lock
 * would then wait with it.
 */
export function purgeProvEvents(client: TransactionQuerier, analysisId: string): ResultAsync<void, DbError> {
    // An analysis whose id is no UUID has no fact, and the server refuses to compare its id with the column.
    if (!isUuid(analysisId)) return okAsync(undefined);
    return tryMutation("provEvents.purge", async () => {
        // The server keeps the session of a lost host, and with it the lock and the rows of the gaps. Each numbering and each
        // refusal of the analysis fails until the server ends that session.
        await client.query(withLockOf(analysisId, "SET LOCAL idle_in_transaction_session_timeout = '30s'"));
        await client.query({ text: "INSERT INTO cortex_purged_analyses (analysis_id) VALUES ($1) ON CONFLICT DO NOTHING", values: [analysisId] });
        await client.query({
            // The rows are locked in the order of `markProvEventsAppended`, thus a mark of the same rows cannot wait for the purge
            // while the purge waits for the mark.
            text: `UPDATE cortex_prov_events e SET delta = NULL
                   FROM (SELECT event_id FROM cortex_prov_events
                         WHERE analysis_id = $1 AND gap IS NOT NULL AND delta IS NOT NULL
                         ORDER BY event_id FOR NO KEY UPDATE) AS refused
                   WHERE e.analysis_id = $1 AND e.event_id = refused.event_id`,
            values: [analysisId],
        });
    });
}

/**
 * Record that the log has each part of the facts. A row with no number, which the log cannot have, is an error. The change
 * commits on its own, thus `q` must have no open transaction. Each lock wait fails after 10 s, and the call then marks no fact.
 */
export function markProvEventsAppended(q: Querier, analysisId: string, eventIds: readonly string[]): ResultAsync<void, DbError> {
    const id = uuidLiteral(analysisId);
    return tryMutation("provEvents.markAppended", async () => {
        // The rows are locked in one order, thus two processes that mark the same rows cannot wait for each other. The
        // statement has no condition on `appended_at`: with one, the planner takes the index of the rows that wait, and it
        // reads each one of the analysis.
        const statement = `UPDATE cortex_prov_events e
            SET appended_at = coalesce(e.appended_at, clock_timestamp()), delta = CASE WHEN e.gap IS NOT NULL THEN e.delta END
            FROM (SELECT event_id FROM cortex_prov_events
                  WHERE analysis_id = ${id} AND event_id = ANY(ARRAY[${eventIds.map(escapeLiteral).join()}]::text[])
                  ORDER BY event_id FOR NO KEY UPDATE) AS sent
            WHERE e.analysis_id = ${id} AND e.event_id = sent.event_id`;
        await q.query(messageOf(statement));
    });
}

/** The analyses with a fact that the log does not have, also one with no number. */
export function queryAnalysesWithWaitingProvEvents(q: Querier): ResultAsync<string[], DbError> {
    return tryQuery("provEvents.queryAnalyses", async () => {
        const { rows } = await q.query<{ analysis_id: string }>("SELECT DISTINCT analysis_id FROM cortex_prov_events WHERE appended_at IS NULL");
        return rows.map((row) => row.analysis_id);
    });
}
