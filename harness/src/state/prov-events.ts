/**
 * The kept provenance facts: the rows of `cortex_prov_events`, one for each fact. No other module reads or writes the
 * table, and no code deletes a row: the rows are the only memory of the numbers and of the event ids, also after a purge
 * of the analysis.
 *
 * A row is in one of these states. The checks of the table permit no other one.
 *
 * - no number: the fact is stored, and {@link numberProvEvents} did not see it yet
 * - it waits: it has its number, and the log does not have it
 * - it is sent: the log has it, and only a row that became a gap still has a content
 */

import { okAsync, type ResultAsync } from "neverthrow";
import { escapeLiteral } from "pg";

import { tryMutation, tryQuery, type DbError } from "../lib/db-result.js";
import type { Querier } from "./db.js";

/** The first key of the lock of an analysis for the numbers of its events. The second key is the hash of its id. */
const NUMBER_LOCK_SPACE = 6_402_817;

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
        const id = `${escapeLiteral(analysisId)}::uuid`;
        return tryMutation("provEvents.number", async () => {
            // One message with no parameter is one transaction, and the server ends it with no other message. With `BEGIN` and
            // `COMMIT` in messages of their own, a host that is lost between them leaves the rows locked, and each insert of one
            // of their event ids then waits with no limit.
            //
            // The lock is a statement of its own, and the level is `READ COMMITTED` also on a host with a stricter default: the
            // snapshot of the numbering must be newer than the lock, else the highest number that it reads could be old.
            //
            // `max` runs one time for each scope, as a read of the last number of the scope in the unique key.
            await q.query(`SET TRANSACTION ISOLATION LEVEL READ COMMITTED;
                SET LOCAL lock_timeout = '10s';
                SELECT pg_advisory_xact_lock(${String(NUMBER_LOCK_SPACE)}, uuid_hash(${id}));
                WITH fresh AS (
                    SELECT event_id, scope, row_number() OVER (PARTITION BY scope ORDER BY seq) AS place
                    FROM cortex_prov_events
                    WHERE analysis_id = ${id} AND ord IS NULL
                ), scopes AS MATERIALIZED (
                    SELECT s.scope, coalesce((SELECT max(e.ord) FROM cortex_prov_events e WHERE e.analysis_id = ${id} AND e.scope = s.scope), -1) AS last
                    FROM (SELECT DISTINCT scope FROM fresh) AS s
                )
                UPDATE cortex_prov_events e SET ord = scopes.last + fresh.place
                FROM fresh JOIN scopes ON scopes.scope = fresh.scope
                WHERE e.analysis_id = ${id} AND e.event_id = fresh.event_id`);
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
 * the row is its only copy. `undefined` says that the row is no gap, because another process sent its content and the log
 * has it.
 */
export function turnProvEventIntoGap(q: Querier, analysisId: string, eventId: string, reason: string): ResultAsync<string | undefined, DbError> {
    return tryMutation("provEvents.turnIntoGap", async () => {
        const { rows } = await q.query<{ gap: string | null }>({
            text: `UPDATE cortex_prov_events SET gap = CASE WHEN appended_at IS NULL THEN coalesce(gap, $3) ELSE gap END
                   WHERE analysis_id = $1 AND event_id = $2
                   RETURNING gap`,
            values: [analysisId, eventId, reason],
        });
        return rows[0]?.gap ?? undefined;
    });
}

/** Record that the log has each part of the facts. A row with no number, which the log cannot have, is an error. */
export function markProvEventsAppended(q: Querier, analysisId: string, eventIds: readonly string[]): ResultAsync<void, DbError> {
    return tryMutation("provEvents.markAppended", async () => {
        await q.query({
            // The rows are locked in one order, thus two processes that mark the same rows cannot wait for each other. The
            // statement has no condition on `appended_at`: with one, the planner takes the index of the rows that wait, and it
            // reads each one of the analysis.
            text: `UPDATE cortex_prov_events e
                   SET appended_at = coalesce(e.appended_at, clock_timestamp()), delta = CASE WHEN e.gap IS NOT NULL THEN e.delta END
                   FROM (SELECT event_id FROM cortex_prov_events
                         WHERE analysis_id = $1 AND event_id = ANY($2::text[])
                         ORDER BY event_id FOR NO KEY UPDATE) AS sent
                   WHERE e.analysis_id = $1 AND e.event_id = sent.event_id`,
            values: [analysisId, eventIds],
        });
    });
}

/** The analyses with a fact that the log does not have, also one with no number. */
export function queryAnalysesWithWaitingProvEvents(q: Querier): ResultAsync<string[], DbError> {
    return tryQuery("provEvents.queryAnalyses", async () => {
        const { rows } = await q.query<{ analysis_id: string }>("SELECT DISTINCT analysis_id FROM cortex_prov_events WHERE appended_at IS NULL");
        return rows.map((row) => row.analysis_id);
    });
}
