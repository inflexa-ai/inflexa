/**
 * What the ledgers say of the files that a step or a tool call read: the output that speaks for each file, and whether the
 * step that wrote it wrote its last byte before the reader started.
 */

import type { ResultAsync } from "neverthrow";

import { tryQuery, type DbError } from "../lib/db-result.js";
import { presentFirst } from "../lib/present.js";
import { RUNS_ROOT, SYNTHESIS_STEP_ID } from "../workspace/paths.js";
import type { Querier } from "./db.js";
import { eachPage, IS_FILE_SHAPE, isItemPath, type DatasetKind } from "./file-rows.js";
import { namesFile, nearestOutputSql } from "./outputs.js";
import { DB_CLOCK_ISO, ENDED_STEP_STATUSES } from "./step-executions.js";

declare const READ_START: unique symbol;

/**
 * A time from {@link queryReadStart}. The end of a step and the use of a lease have the clock of the database, thus a time of
 * another clock has no order with them.
 */
export type ReadStart = string & { readonly [READ_START]: true };

/** Who read the files: a step, whose row has its start, or a reader with no row, for example a tool call of a chat. */
export type EvidenceReader = { readonly runId: string; readonly stepId: string } | { readonly startedAt: ReadStart };

/** A file of an analysis. The path is below the tree of the analysis. */
export type ReadPlace = { readonly analysisId: string; readonly path: string };

export type ReadEvidence = ReadPlace & {
    /** The output at the path, or the folder dataset with the path as a member. `null`: no output names the file. */
    readonly output: {
        readonly path: string;
        readonly isFile: boolean;
        readonly hash: string | null;
        readonly sizeBytes: number | null;
        readonly storedVersion: string | null;
        /**
         * Whether the rows show that the step that writes at the path wrote its last byte before the reader started: the
         * step and each of its leases ended before that start.
         *
         * A step releases its machine before it registers an output. Thus only a failure leaves a machine that the rows
         * do not show: a teardown that failed after the release, or a release that failed and came later, because the
         * sweep deletes its row after 5 minutes. For these, `fileOf` compares the size of a file that has an output of
         * its own. `undefined`: nobody gave the start of the reader.
         */
        readonly isLast: boolean | undefined;
    } | null;
};

/** The step whose folder holds the path. A file of the run folder itself is of the synthesis. */
function writerOf(path: string): { readonly runId: string | null; readonly stepId: string | null } {
    const [root, runId, entry, below] = path.split("/");
    if (root !== RUNS_ROOT || runId === undefined || entry === undefined) return { runId: null, stepId: null };
    return { runId, stepId: below === undefined ? SYNTHESIS_STEP_ID : entry };
}

/**
 * One page of {@link queryReadEvidence}: `$1` to `$4` the places with their writers, `$5` and `$6` the step that read
 * them, or `$7` the start of a reader with no row. `has_ended`: the writer ended, with each of its leases, before the start
 * of the reader.
 *
 * A step that a retry reused also has a row in the run of the retry, with no time, and its files stay in the folder of
 * the run that ran it. The key of the lease of a step is the id of its workflow, and the synthesis has none.
 *
 * Only the key of the step is a condition of the subquery. With an `EXISTS`, or with the analysis as a condition, the
 * planner can read each step of the table or of the analysis for a place. The leases are one set for the page, because no
 * index has the key of a released lease: with the key as a condition, the planner can read each lease for a place.
 */
const READ_EVIDENCE = `WITH reader AS MATERIALIZED (
        SELECT COALESCE($7::timestamptz, (SELECT started_at::timestamptz FROM cortex_step_executions WHERE run_id = $5 AND step_id = $6)) AS start
    )
    SELECT k.analysis_id, k.path, i.path AS item, i.shape, i.any_slice_name, NULLIF(i.hash, '') AS hash, i.size_bytes AS size, i.stored_version,
        (
            SELECT s.analysis_id = k.analysis_id
                   AND s.status IN (${ENDED_STEP_STATUSES})
                   AND s.completed_at::timestamptz < (SELECT start FROM reader)
                   AND (s.child_workflow_id IN (
                           SELECT lease_key FROM cortex_sandbox_leases WHERE state <> 'released' OR last_used_at >= (SELECT start FROM reader)
                       )) IS NOT TRUE
            FROM cortex_step_executions s WHERE s.run_id = k.run_id AND s.step_id = k.step_id
        ) IS TRUE AS has_ended
    FROM unnest($1::text[], $2::text[], $3::text[], $4::text[]) AS k(analysis_id, path, run_id, step_id)
    LEFT JOIN LATERAL (${nearestOutputSql("k.analysis_id")}) AS i ON true`;

/** The start of a reader with no row. Ask for it before the first byte of the read. */
export function queryReadStart(q: Querier): ResultAsync<ReadStart, DbError> {
    return tryQuery("readEvidence.start", async () => {
        // The start has the cut of the end of a step. With its microseconds, it would come after the end of a step that ended later in
        // the same millisecond.
        const { rows } = await q.query<{ start: ReadStart }>(`SELECT ${DB_CLOCK_ISO} AS start`);
        return presentFirst(rows).start;
    });
}

/**
 * The evidence of each place that `reader` read. With no reader, nobody knows which step ended before it. A path that
 * breaks the rule of an output has no entry, and the order of the entries is not defined. After an abort of `signal` no
 * further page starts.
 */
export function queryReadEvidence(
    q: Querier,
    reader: EvidenceReader | undefined,
    places: readonly ReadPlace[],
    signal?: AbortSignal,
): ResultAsync<ReadEvidence[], DbError> {
    const op = "readEvidence.query";
    const readerValues =
        reader === undefined ? [null, null, null] : "startedAt" in reader ? [null, null, reader.startedAt] : [reader.runId, reader.stepId, null];
    const asked = places.filter((place) => isItemPath(place.path));
    const ask = (page: readonly ReadPlace[]): ResultAsync<ReadEvidence[], DbError> =>
        tryQuery(op, async () => {
            const writers = page.map(({ path }) => writerOf(path));
            const { rows } = await q.query<
                { analysis_id: string; path: string; has_ended: boolean } & (
                    | { item: null }
                    | {
                          item: string;
                          shape: "file" | DatasetKind;
                          any_slice_name: boolean;
                          hash: string | null;
                          size: string | null;
                          stored_version: string | null;
                      }
                )
            >({
                text: READ_EVIDENCE,
                values: [
                    page.map((place) => place.analysisId),
                    page.map((place) => place.path),
                    writers.map((writer) => writer.runId),
                    writers.map((writer) => writer.stepId),
                    ...readerValues,
                ],
            });
            return rows.map((row): ReadEvidence => {
                const output =
                    row.item !== null && namesFile(row)
                        ? {
                              path: row.item,
                              isFile: IS_FILE_SHAPE[row.shape],
                              hash: row.hash,
                              sizeBytes: row.size === null ? null : Number(row.size),
                              storedVersion: row.stored_version,
                              isLast: reader === undefined ? undefined : row.has_ended,
                          }
                        : null;
                return { analysisId: row.analysis_id, path: row.path, output };
            });
        });
    return eachPage(asked, ask, { op, signal }).map((pages) => pages.flat());
}
