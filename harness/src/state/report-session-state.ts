/**
 * The report session-state store -- the mutable working state of one report session.
 *
 * One row holds the state of one report session, keyed by the thread id. The row
 * holds the in-progress draft document and the pinned snapshot. The row is mutable,
 * and it differs from a recorded version this way. A session reads the state, writes
 * the snapshot one time at the start, and persists the document as the composition
 * proceeds.
 *
 * The snapshot writes at row creation. The write is insert-if-absent through
 * ON CONFLICT DO NOTHING. Thus two concurrent first calls make one row, and the
 * winner keeps its snapshot. The store reads the row back after the write, thus the
 * caller sees the durable state whichever call won.
 *
 * The document column and the snapshot column are each nullable. A row exists with a
 * snapshot and no document yet, because the pin writes the snapshot first and the
 * document lands later. A null column reads as a null value.
 *
 * `seen_charts` maps a block id to the hash of the chart value that the last look
 * showed. `rendered_view` holds the view of the last finished draft, thus a person
 * reads that report while the agent edits the draft. A view can be 32 MiB and each
 * tool call reads the state, thus only `readDraft` selects the view.
 *
 * A read parses the stored document with the draft schema, and the stored snapshot
 * with `parseSnapshot`. The document is the draft document, because an in-progress
 * document can be incomplete. A column that fails a parse reads as a typed error, and
 * it does not crash. An absent row reads as a normal absence.
 *
 * The row also holds the derivation list of the session. One record chains a derived
 * table to the evidence that made it: the output path, the output hash, the source
 * paths with their hashes, the script hash, and the script text. A record is
 * immutable, and the append refuses a repeated output path. A row that holds no list
 * reads as an empty list.
 *
 * A persist is a compare-and-swap. The load reads the prior document, and the persist
 * lands only when the row still holds it. Thus two concurrent turns cannot both land,
 * and the loser reads the state again.
 *
 * A persist that names an authoring call stores the result of the call in
 * `cortex_authoring_results`, in the transaction of the document and under the lock
 * of the row. A second persist of the same call finds that result and writes nothing.
 *
 * A script has one row in the same table, with the key of its `run_script` call. The row
 * names the run that can change the session, and it lists the changes of the script: its
 * edits and its derived tables. A claim gives the row to a new run. A change adds its
 * lines in its own transaction, and only while the row names its run. Thus a run that lost
 * its claim lands nothing more, and the list that a claim gives is final.
 *
 * Each transaction locks the row of the session before the row of a result, in the order of
 * the purge of the analysis. Thus no two of them wait for each other.
 *
 * A purge of the analysis removes the row through the analysis-id cascade.
 */

import { type Result, type ResultAsync, err, ok, okAsync } from "neverthrow";
import type { Querier } from "../state/db.js";
import { z } from "zod";

import type { ReportView } from "../contracts/report-view.js";
import { type AlsoWrite, type Connectable, type DbError, type TransactionQuerier, tryMutation, tryQuery, withLimitedTransaction } from "../lib/db-result.js";
import type { Logger } from "../lib/logger.js";
import { nullProtoRecord } from "../lib/null-proto.js";
import type { DomainError } from "../lib/result.js";
import { DraftDocumentSchema, type DraftDocument } from "../report-model/draft.js";
import type { ReportSnapshot } from "../report-model/reference-resolver.js";
import { withAnalysisRow } from "./analyses.js";
import { parseReportView, serializeReportView } from "./report-versions.js";
import { parseSnapshot, reduceIssues, type SchemaIssue } from "./snapshot-parse.js";

/** One source of a derivation: the pinned path that the script read, and the hash of that path. */
export type DerivationSource = {
    readonly path: string;
    readonly hash: string;
};

/**
 * One derivation of a session.
 *
 * The record chains the derived table to the evidence that made it, thus a verifier mounts the same
 * sources, runs the same script, and compares the output hash. The script text rides the record, thus the
 * verifier needs no second store.
 *
 * `outputPath` is the workspace-root-relative path of the derived file, and it is the key that the served
 * membership holds. A record is immutable, thus a new derivation takes a new output path.
 */
export type DerivationRecord = {
    readonly outputPath: string;
    readonly outputHash: string;
    readonly sources: readonly DerivationSource[];
    readonly scriptHash: string;
    readonly script: string;
    /** The one-line description that the call of the script gave. */
    readonly scriptName?: string | undefined;
};

const DerivationSourceSchema = z.object({ path: z.string(), hash: z.string() });

const DerivationRecordSchema = z.object({
    outputPath: z.string(),
    outputHash: z.string(),
    sources: z.array(DerivationSourceSchema),
    scriptHash: z.string(),
    script: z.string(),
    scriptName: z.string().optional(),
});

const DerivationListSchema = z.array(DerivationRecordSchema);

const ScriptChangesSchema = z.array(z.string());

/** What one run of a script changed. `key` is the key of its `run_script` call, and `run` is the id of this run. */
export type ScriptChange = {
    readonly key: string;
    readonly run: string;
    readonly changes: readonly string[];
};

/**
 * The outcome of an append. `appended` landed the record. `duplicate` means that a record already holds the
 * output path, thus the list stays as it is. `absent` means that no row holds the thread. `taken-over` means
 * that the script has no claim for this run, thus the append wrote nothing.
 */
export type AppendDerivationOutcome = "appended" | "duplicate" | "absent" | "taken-over";

/** The state of one report session, as the store gives it back. */
export type ReportSessionState = {
    readonly threadId: string;
    readonly analysisId: string;
    /** The in-progress draft document, or `null` before the first document lands. */
    readonly document: DraftDocument | null;
    /** The pinned snapshot, or `null` before the pin writes it. */
    readonly snapshot: ReportSnapshot | null;
    /** The derivations of the session, in the order that they landed. A row with no list reads as empty. */
    readonly derivations: readonly DerivationRecord[];
    /**
     * The hash of the draft that the last preview rendered, or `null` before the first preview. The thread list reads
     * its presence as `rendered`, thus no write sets it back to `null`.
     */
    readonly renderedDocumentHash: string | null;
    /** The hash of the chart value that the last look at each block showed, keyed by the block id. */
    readonly seenCharts: Readonly<Record<string, string>>;
    readonly createdAt: Date;
};

/** The snapshot and the anchor of a row to create. */
export type WriteSnapshotInput = {
    readonly threadId: string;
    readonly analysisId: string;
    /** The pinned snapshot, stored as given. */
    readonly snapshot: ReportSnapshot;
};

/** The document to persist against an existing row, and the prior document that the load read. */
export type PersistDocumentInput = {
    readonly threadId: string;
    /** The draft document, stored as given. */
    readonly document: DraftDocument;
    /**
     * The prior document that the load read, or `null` before the first document lands.
     * The persist lands only when the row still holds it, thus a concurrent turn that
     * landed first turns this persist into a conflict.
     */
    readonly expected: DraftDocument | null;
    /**
     * The authoring call that lands the document, keyed by its turn and its id. What the store keeps
     * for it lands in the transaction of the document, under the lock of the row.
     */
    readonly call?: AuthoringCall;
};

/**
 * The call of the model that lands the document, and what the store keeps for it: the `result` of a direct call, or the `changes` of one
 * run of a script. A script makes many edits with one key, thus none of them is a replay.
 */
export type AuthoringCall = {
    readonly key: string;
    /**
     * Runs in the transaction of the persist, after the document and the result or the changes, and
     * its `err` rolls them back. Only the persist that landed the document runs it.
     */
    readonly also?: AlsoWrite;
} & ({ readonly result: unknown } | Pick<ScriptChange, "run" | "changes">);

/**
 * The outcome of a persist. `persisted` landed the document. `conflict` means the row
 * no longer holds the expected prior document, thus a concurrent turn landed first and
 * this turn must read the state again. `absent` means no row holds the thread.
 * `replayed` means that the row already holds a result for the call, thus an earlier
 * run of the call landed, and the persist wrote nothing. `taken-over` means that the
 * script has no claim for this run, thus the persist wrote nothing.
 */
export type PersistOutcome = "persisted" | "conflict" | "absent" | "replayed" | "taken-over";

/**
 * The outcome of a stamp. `stamped` wrote the hash on the row. `absent` means that no row holds the
 * thread, thus the stamp wrote nothing. A stamp reads nothing before the write.
 */
export type StampOutcome = "stamped" | "absent";

export type SaveRenderedViewOutcome = "stamped" | "conflict" | "absent";

/** The view of one finished draft, and the hash of that draft. */
export type RenderedView = {
    readonly hash: string;
    readonly view: ReportView;
};

export type ReportDraft = {
    readonly state: ReportSessionState;
    readonly rendered: RenderedView | null;
};

/**
 * A stored row that a read cannot parse with the current schemas. It names the
 * thread id and the part that failed, and it carries the reduced issues.
 */
export type SessionStateReadError = {
    readonly type: "corrupt_session_state";
    readonly op: string;
    readonly threadId: string;
    readonly part: "document" | "snapshot" | "derivations" | "seenCharts" | "view";
    readonly issues: readonly SchemaIssue[];
};

// The read error is a `DomainError` (string `type`) -- the compile-time check keeps
// it inside the cross-subsystem error vocabulary.
type _AssertReadError = SessionStateReadError extends DomainError ? true : never;
const _assertReadError: _AssertReadError = true;

export type ReportSessionStateStore = {
    /**
     * The state of a thread, or `null` when no row holds it. A parse failure on a
     * stored column reads as a typed error, and an absent row reads as a normal
     * absence.
     */
    readState(threadId: string): ResultAsync<ReportSessionState | null, DbError | SessionStateReadError>;
    /**
     * Write the snapshot at row creation, insert-if-absent. Two concurrent first
     * calls make one row through ON CONFLICT DO NOTHING, and the winner keeps its
     * snapshot. The store reads the row back, thus the caller sees the durable state.
     */
    writeSnapshot(input: WriteSnapshotInput): ResultAsync<ReportSessionState, DbError | SessionStateReadError>;
    /**
     * Persist the document of a thread against the prior document that the load read.
     * The row must exist, pinned by `writeSnapshot` first. The update lands only when
     * the row still holds the prior document. `persisted` landed it, `conflict` means a
     * concurrent turn landed first, and `absent` means no row holds the thread.
     */
    persistDocument(input: PersistDocumentInput): ResultAsync<PersistOutcome, DbError>;
    /** The stored result of a direct call of a thread. `null` when that call landed no document. */
    readCallResult(threadId: string, callKey: string): ResultAsync<{ readonly result: unknown } | null, DbError>;
    /**
     * Give the session to the run `run` of the script `key`, and give the changes that the earlier runs of the script landed, in their
     * order. No earlier run lands a change after that, also when it still lives.
     *
     * The claim takes the row also when there are changes, thus the caller refuses the run then. A thread with no row gives an empty
     * list and keeps no claim.
     */
    claimScript(threadId: string, key: string, run: string): ResultAsync<readonly string[], DbError>;
    /**
     * Save the view and hash together while the row still holds the expected document.
     * `conflict` means the document differs. `absent` means that no row holds the thread.
     *
     * `also` runs in one transaction with the save, after it, and its `err` rolls the save back. Only
     * the outcome `stamped` runs it.
     */
    saveRenderedView(threadId: string, rendered: RenderedView, expected: DraftDocument | null, also?: AlsoWrite): ResultAsync<SaveRenderedViewOutcome, DbError>;
    /**
     * Read the state and last saved view together for a live thread in the analysis.
     * A later change of the document keeps the saved view.
     */
    readDraft(threadId: string, analysisId: string): ResultAsync<ReportDraft | null, DbError | SessionStateReadError>;
    /**
     * Stamp the hash of the chart value that a look showed, for one block. The stamp keeps the entry of each
     * other block. `absent` means that no row holds the thread.
     */
    stampSeenChart(threadId: string, blockId: string, hash: string): ResultAsync<StampOutcome, DbError>;
    /**
     * Append one derivation record to the list of a thread. The output path is unique across the list,
     * thus a repeated path refuses with `duplicate` and the stored list stays as it is. `absent` means
     * that no row holds the thread.
     *
     * `script` is the run of the script that derived the table. Its changes land in one transaction with
     * the append.
     *
     * `also` runs in one transaction with the append, after it and after the changes, and its `err` rolls
     * them back. Only the outcome `appended` runs it.
     */
    appendDerivation(threadId: string, record: DerivationRecord, also?: AlsoWrite, script?: ScriptChange): ResultAsync<AppendDerivationOutcome, DbError>;
};

export type ReportSessionStateStoreDeps = {
    readonly pool: Querier & Connectable;
    readonly logger?: Logger;
};

/** The full row projection every read shares. */
const STATE_COLUMNS = "thread_id, analysis_id, document, snapshot, derivations, rendered_document_hash, seen_charts, created_at";

type SessionStateRow = {
    readonly thread_id: string;
    readonly analysis_id: string;
    readonly document: unknown;
    readonly snapshot: unknown;
    readonly derivations: unknown;
    readonly rendered_document_hash: string | null;
    readonly seen_charts: unknown;
    readonly created_at: Date;
};

/**
 * The insert. The row carries the snapshot at creation, and the document lands later
 * through `persistDocument`. ON CONFLICT DO NOTHING keeps the first row, thus a
 * second first call cannot replace the snapshot.
 */
const INSERT_SQL = `INSERT INTO cortex_report_session_state
    (thread_id, analysis_id, snapshot)
  VALUES ($1, $2, $3::jsonb)
  ON CONFLICT (thread_id) DO NOTHING`;

/**
 * The stored map of the seen charts, or `null` when an entry is no string. The walk reads the own keys, because a
 * zod record drops a `__proto__` key and a block can have that id. A null column is an empty map.
 */
function parseSeenCharts(stored: unknown): Readonly<Record<string, string>> | null {
    const seen = nullProtoRecord<string>();
    for (const [blockId, hash] of Object.entries(stored ?? {})) {
        if (typeof hash !== "string") return null;
        seen[blockId] = hash;
    }
    return seen;
}

/** The error that rolls back the transaction of a run with no claim. The store gives it as an outcome. */
type TakenOver = "taken-over";

function takenOverAsOutcome(error: DbError | TakenOver): Result<TakenOver, DbError> {
    return error === "taken-over" ? ok(error) : err(error);
}

function rowToState(row: SessionStateRow): Result<ReportSessionState, SessionStateReadError> {
    let document: DraftDocument | null = null;
    if (row.document !== null) {
        const parsed = DraftDocumentSchema.safeParse(row.document);
        if (!parsed.success) {
            return err({
                type: "corrupt_session_state",
                op: "report-session-state.read",
                threadId: row.thread_id,
                part: "document",
                issues: reduceIssues(parsed.error),
            });
        }
        document = parsed.data;
    }
    let snapshot: ReportSnapshot | null = null;
    if (row.snapshot !== null) {
        const parsed = parseSnapshot(row.snapshot);
        if (parsed.isErr()) {
            return err({
                type: "corrupt_session_state",
                op: "report-session-state.read",
                threadId: row.thread_id,
                part: "snapshot",
                issues: parsed.error,
            });
        }
        snapshot = parsed.value;
    }
    // A row that predates the list carries SQL NULL, and a session that derived nothing carries none
    // either. Both read as an empty list, because a session with no derivation has none.
    let derivations: readonly DerivationRecord[] = [];
    if (row.derivations !== null && row.derivations !== undefined) {
        const parsed = DerivationListSchema.safeParse(row.derivations);
        if (!parsed.success) {
            return err({
                type: "corrupt_session_state",
                op: "report-session-state.read",
                threadId: row.thread_id,
                part: "derivations",
                issues: reduceIssues(parsed.error),
            });
        }
        derivations = parsed.data;
    }
    const seenCharts = parseSeenCharts(row.seen_charts);
    if (seenCharts === null) {
        return err({
            type: "corrupt_session_state",
            op: "report-session-state.read",
            threadId: row.thread_id,
            part: "seenCharts",
            issues: [{ path: "", message: "a seen chart holds no hash" }],
        });
    }
    return ok({
        threadId: row.thread_id,
        analysisId: row.analysis_id,
        document,
        snapshot,
        derivations,
        renderedDocumentHash: row.rendered_document_hash,
        seenCharts,
        createdAt: row.created_at,
    });
}

/**
 * Create a `ReportSessionStateStore` bound to a Postgres pool. The
 * `cortex_report_session_state` table is provisioned by the state-init DDL.
 */
export function createReportSessionStateStore({ pool }: ReportSessionStateStoreDeps): ReportSessionStateStore {
    function withAlso<T, E>(
        op: string,
        act: T,
        also: ((client: TransactionQuerier) => ResultAsync<void, E>) | undefined,
        statement: (querier: Querier) => ResultAsync<T, DbError>,
    ): ResultAsync<T, E | DbError> {
        if (also === undefined) return statement(pool);
        return withLimitedTransaction<T, E | DbError>(pool, op, (client) =>
            statement(client).andThrough((outcome): ResultAsync<void, E> => (outcome === act ? also(client) : okAsync(undefined))),
        );
    }

    function selectRow(op: string, threadId: string): ResultAsync<SessionStateRow | null, DbError> {
        return tryQuery(op, () =>
            pool.query<SessionStateRow>({
                text: `SELECT ${STATE_COLUMNS} FROM cortex_report_session_state WHERE thread_id = $1`,
                values: [threadId],
            }),
        ).map(({ rows }) => rows[0] ?? null);
    }

    function readState(threadId: string): ResultAsync<ReportSessionState | null, DbError | SessionStateReadError> {
        return selectRow("report-session-state.readState", threadId).andThen((row) => {
            if (!row) return ok(null);
            return rowToState(row);
        });
    }

    function writeSnapshot(input: WriteSnapshotInput): ResultAsync<ReportSessionState, DbError | SessionStateReadError> {
        return withAnalysisRow(pool, "report-session-state.writeSnapshot", input.analysisId, (client) =>
            tryMutation("report-session-state.writeSnapshot", () =>
                client.query({
                    text: INSERT_SQL,
                    values: [input.threadId, input.analysisId, JSON.stringify(input.snapshot)],
                }),
            ),
        )
            .andThen(() => selectRow("report-session-state.writeSnapshot.readBack", input.threadId))
            .andThen((row): Result<ReportSessionState, DbError | SessionStateReadError> => {
                if (!row) {
                    // The insert-if-absent guarantees a row. Absence here is not a normal
                    // condition, thus it rides the error channel.
                    return err({
                        type: "mutation_failed",
                        op: "report-session-state.writeSnapshot.readBack",
                        cause: new Error("row absent after insert-if-absent"),
                    });
                }
                return rowToState(row);
            });
    }

    function persistDocument(input: PersistDocumentInput): ResultAsync<PersistOutcome, DbError> {
        const { threadId, call } = input;
        if (call === undefined) return swapDocument(pool, input);
        return withLimitedTransaction<PersistOutcome, DbError | TakenOver>(pool, "report-session-state.persistDocument", (client) =>
            // The row lock serializes each persist of the thread. The snapshot of this statement is
            // older than its wait, thus only a later statement sees the result that the first run
            // of the call committed.
            tryQuery("report-session-state.persistDocument.lock", () =>
                client.query<{ analysis_id: string }>({
                    text: "SELECT analysis_id FROM cortex_report_session_state WHERE thread_id = $1 FOR UPDATE",
                    values: [threadId],
                }),
            ).andThen(({ rows }): ResultAsync<PersistOutcome, DbError | TakenOver> => {
                const row = rows[0];
                if (row === undefined) return okAsync("absent");
                return swapDocument(client, input).andThrough((outcome): ResultAsync<void, DbError | TakenOver> => {
                    if (outcome !== "persisted") return okAsync(undefined);
                    const kept: ResultAsync<unknown, DbError | TakenOver> =
                        "result" in call
                            ? tryMutation("report-session-state.persistDocument.result", () =>
                                  client.query({
                                      text: "INSERT INTO cortex_authoring_results (thread_id, call_key, analysis_id, result) VALUES ($1, $2, $3, $4::jsonb)",
                                      values: [threadId, call.key, row.analysis_id, JSON.stringify(call.result)],
                                  }),
                              )
                            : appendChanges(client, threadId, call);
                    return kept.andThen((): ResultAsync<void, DbError> => call.also?.(client) ?? okAsync(undefined));
                });
            }),
        ).orElse(takenOverAsOutcome);
    }

    function claimScript(threadId: string, key: string, run: string): ResultAsync<readonly string[], DbError> {
        return withLimitedTransaction(pool, "report-session-state.claimScript", (client) =>
            tryMutation("report-session-state.claimScript", async () => {
                // `FOR KEY SHARE` and the delete of a purge wait for each other at the row of the session, and the purge
                // deletes this table after it. Thus no claim stays after a purge.
                const { rows } = await client.query<{ changes: unknown }>({
                    text: `INSERT INTO cortex_authoring_results AS stored (thread_id, call_key, analysis_id, result)
  SELECT thread_id, $2, analysis_id, jsonb_build_object('run', $3::text, 'changes', '[]'::jsonb)
    FROM cortex_report_session_state
   WHERE thread_id = $1
     FOR KEY SHARE
  ON CONFLICT (thread_id, call_key) DO UPDATE SET result = stored.result || jsonb_build_object('run', $3::text)
  RETURNING result->'changes' AS changes`,
                    values: [threadId, key, run],
                });
                const row = rows[0];
                return row === undefined ? [] : ScriptChangesSchema.parse(row.changes);
            }),
        );
    }

    function appendChanges(client: TransactionQuerier, threadId: string, { key, run, changes }: ScriptChange): ResultAsync<void, DbError | TakenOver> {
        return tryMutation("report-session-state.appendChanges", () =>
            client.query({
                text: `UPDATE cortex_authoring_results
   SET result = jsonb_set(result, '{changes}', result->'changes' || $4::jsonb)
 WHERE thread_id = $1 AND call_key = $2 AND result->>'run' = $3`,
                values: [threadId, key, run, JSON.stringify(changes)],
            }),
        ).andThen(({ rowCount }): Result<void, TakenOver> => (rowCount === 1 ? ok(undefined) : err("taken-over")));
    }

    function readCallResult(threadId: string, callKey: string): ResultAsync<{ readonly result: unknown } | null, DbError> {
        return tryQuery("report-session-state.readCallResult", () =>
            pool.query<{ result: unknown }>({
                text: "SELECT result FROM cortex_authoring_results WHERE thread_id = $1 AND call_key = $2",
                values: [threadId, callKey],
            }),
        ).map(({ rows }) => {
            const row = rows[0];
            return row === undefined ? null : { result: row.result };
        });
    }

    function swapDocument(querier: Querier, input: PersistDocumentInput): ResultAsync<PersistOutcome, DbError> {
        return tryMutation("report-session-state.persistDocument", async () => {
            // The prior document rides as SQL NULL when absent, thus the compare-and-swap
            // matches a fresh row whose document column is null. A JSON `null` would be a
            // distinct jsonb value, and it would never match the null column.
            const expected = input.expected === null ? null : JSON.stringify(input.expected);
            const replayKey = input.call !== undefined && "result" in input.call ? input.call.key : null;
            // One statement tells a conflict from an absence and from a replay. `existed` counts
            // the row, `held` counts the stored result of the call, and `updated` counts the
            // compare-and-swap. A row that exists but did not update, with no stored result,
            // holds a different prior document, thus a concurrent turn landed first. A persist
            // with no call, or of an edit of a script, sends a NULL key, and it matches no result.
            const { rows } = await querier.query<{ existed: number; held: number; updated: number }>({
                text: `WITH target AS (
    SELECT 1 FROM cortex_report_session_state WHERE thread_id = $1
  ), held AS (
    SELECT 1 FROM cortex_authoring_results WHERE thread_id = $1 AND call_key = $4
  ), updated AS (
    UPDATE cortex_report_session_state
       SET document = $2::jsonb
     WHERE thread_id = $1 AND document IS NOT DISTINCT FROM $3::jsonb
       AND NOT EXISTS (SELECT 1 FROM held)
    RETURNING 1
  )
  SELECT (SELECT COUNT(*) FROM target)::int AS existed, (SELECT COUNT(*) FROM held)::int AS held, (SELECT COUNT(*) FROM updated)::int AS updated`,
                values: [input.threadId, JSON.stringify(input.document), expected, replayKey],
            });
            const row = rows[0];
            if (row === undefined || row.existed === 0) return "absent";
            if (row.held > 0) return "replayed";
            return row.updated > 0 ? "persisted" : "conflict";
        });
    }

    function saveRenderedView(
        threadId: string,
        rendered: RenderedView,
        expected: DraftDocument | null,
        also?: AlsoWrite,
    ): ResultAsync<SaveRenderedViewOutcome, DbError> {
        return withAlso("report-session-state.saveRenderedView", "stamped", also, (querier) => stampView(querier, threadId, rendered, expected));
    }

    function stampView(
        querier: Querier,
        threadId: string,
        rendered: RenderedView,
        expected: DraftDocument | null,
    ): ResultAsync<SaveRenderedViewOutcome, DbError> {
        return tryMutation("report-session-state.saveRenderedView", async () => {
            const { rows } = await querier.query<{ existed: number; updated: number }>({
                text: `WITH target AS (
    SELECT 1 FROM cortex_report_session_state WHERE thread_id = $1
  ), updated AS (
    UPDATE cortex_report_session_state
       SET rendered_document_hash = $2, rendered_view = $3::json
     WHERE thread_id = $1 AND document IS NOT DISTINCT FROM $4::jsonb
    RETURNING 1
  )
  SELECT (SELECT COUNT(*) FROM target)::int AS existed, (SELECT COUNT(*) FROM updated)::int AS updated`,
                values: [threadId, rendered.hash, serializeReportView(rendered.view), expected === null ? null : JSON.stringify(expected)],
            });
            const row = rows[0];
            if (row === undefined || row.existed === 0) return "absent";
            return row.updated > 0 ? "stamped" : "conflict";
        });
    }

    function readDraft(threadId: string, analysisId: string): ResultAsync<ReportDraft | null, DbError | SessionStateReadError> {
        return tryQuery("report-session-state.readDraft", () =>
            pool.query<SessionStateRow & { readonly rendered_view: unknown }>({
                text: `SELECT ${STATE_COLUMNS}, rendered_view
                         FROM cortex_report_session_state
                        WHERE thread_id = $1 AND analysis_id = $2
                          AND EXISTS (
                              SELECT 1
                                FROM cortex_analysis_threads
                               WHERE thread_id = $1 AND analysis_id = $2
                                 AND thread_type = 'report' AND deleted_at IS NULL
                          )`,
                values: [threadId, analysisId],
            }),
        ).andThen(({ rows }): Result<ReportDraft | null, SessionStateReadError> => {
            const row = rows[0];
            if (row === undefined) return ok(null);
            return rowToState(row).andThen((state): Result<ReportDraft, SessionStateReadError> => {
                const hash = state.renderedDocumentHash;
                if (hash === null || row.rendered_view === null) return ok({ state, rendered: null });
                return parseReportView(row.rendered_view)
                    .map((view) => ({ state, rendered: { hash, view } }))
                    .mapErr((issues) => ({ type: "corrupt_session_state", op: "report-session-state.readDraft", threadId, part: "view", issues }));
            });
        });
    }

    function stampSeenChart(threadId: string, blockId: string, hash: string): ResultAsync<StampOutcome, DbError> {
        return tryMutation("report-session-state.stampSeenChart", async () => {
            // The merge reads the map of the row that the statement locks, thus a look that waited for a
            // concurrent one keeps the entry of that look.
            const { rowCount } = await pool.query({
                text: `UPDATE cortex_report_session_state
   SET seen_charts = COALESCE(seen_charts, '{}'::jsonb) || jsonb_build_object($2::text, $3::text)
 WHERE thread_id = $1`,
                values: [threadId, blockId, hash],
            });
            return (rowCount ?? 0) > 0 ? "stamped" : "absent";
        });
    }

    function appendDerivation(
        threadId: string,
        record: DerivationRecord,
        also?: AlsoWrite,
        script?: ScriptChange,
    ): ResultAsync<AppendDerivationOutcome, DbError> {
        const afterRecord =
            script === undefined
                ? also
                : (client: TransactionQuerier) =>
                      appendChanges(client, threadId, script).andThen((): ResultAsync<void, DbError> => also?.(client) ?? okAsync(undefined));
        return withAlso<AppendDerivationOutcome, DbError | TakenOver>("report-session-state.appendDerivation", "appended", afterRecord, (querier) =>
            appendRecord(querier, threadId, record),
        ).orElse(takenOverAsOutcome);
    }

    function appendRecord(querier: Querier, threadId: string, record: DerivationRecord): ResultAsync<AppendDerivationOutcome, DbError> {
        return tryMutation("report-session-state.appendDerivation", async () => {
            // One statement tells a duplicate from an absence, the same way the persist does. `existed`
            // counts the row, and `appended` counts the update.
            //
            // The name rule sits in the qualification of the UPDATE, over the row that the statement locks.
            // A read of the CTE would test the list as it stood at the start of the statement: two
            // concurrent appends of one name would each pass that test, and both would land. Postgres
            // re-evaluates the qualification of an UPDATE against the row that it waited for, thus the
            // loser of the race sees the list of the winner and it appends nothing.
            const { rows } = await querier.query<{ existed: number; appended: number }>({
                text: `WITH target AS (
    SELECT thread_id
      FROM cortex_report_session_state
     WHERE thread_id = $1
  ), appended AS (
    UPDATE cortex_report_session_state AS s
       SET derivations = COALESCE(s.derivations, '[]'::jsonb) || $2::jsonb
     WHERE s.thread_id = $1
       AND NOT EXISTS (
         SELECT 1 FROM jsonb_array_elements(COALESCE(s.derivations, '[]'::jsonb)) AS held WHERE held->>'outputPath' = $3
       )
    RETURNING 1
  )
  SELECT (SELECT COUNT(*) FROM target)::int AS existed, (SELECT COUNT(*) FROM appended)::int AS appended`,
                // The record rides as a one-element array, thus the `||` operator appends one element and
                // never merges the fields of an object into the list.
                values: [threadId, JSON.stringify([record]), record.outputPath],
            });
            const row = rows[0];
            if (row === undefined || row.existed === 0) return "absent";
            return row.appended > 0 ? "appended" : "duplicate";
        });
    }

    return {
        readState,
        writeSnapshot,
        persistDocument,
        readCallResult,
        claimScript,
        saveRenderedView,
        readDraft,
        stampSeenChart,
        appendDerivation,
    };
}
