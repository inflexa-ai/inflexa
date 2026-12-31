/**
 * Conversation message store — the harness's owned `ThreadHistory`.
 *
 * Conversation-scoped store with an explicit two-method interface and
 * nothing else bundled in (no semantic recall, no working memory, no title
 * generation). The read side, `loadRecent`, gives the view of the latest
 * compaction marker: the stored markers decide what a turn sends, and the store
 * deletes no row.
 *
 * Scope (see the harness-thread-store spec): conversation threads only. A `threadId` is the
 * UI-generated id of one conversation thread (a random UUID — an analysis
 * has many threads); it is opaque to this module. Workflow and sandbox
 * agent loops never call this; their message durability is the DBOS step
 * cache. The interface vocabulary (`appendTurn` / `loadRecent`) is
 * conversation-turn shaped on purpose, so reaching for it inside a
 * workflow step feels immediately wrong.
 *
 * The view is always a valid AI SDK model-message sequence: it begins on a
 * `user` message — never a `tool`-role continuation — and never splits a
 * tool-call/tool-result pair. A compaction starts only between two rounds, a
 * drop keeps whole turns, and each write of a group is atomic.
 */

import { randomUUID } from "node:crypto";

import type { ModelMessage } from "ai";
import { type Histogram, metrics } from "@opentelemetry/api";
import { ResultAsync, ok, okAsync } from "neverthrow";

import type { TokenUsageRollup } from "../contracts/usage.js";
import { stripNulCharacters } from "../input-sanitization.js";
import { storedJson } from "../lib/stored-json.js";
import { type Connectable, type DbError, type TransactionQuerier, tryMutation, tryQuery, withTransaction } from "../lib/db-result.js";
import type { Logger } from "../lib/logger.js";
import { signalThreads } from "../inbox/thread-events.js";
import { presentFirst } from "../lib/present.js";
import type { Querier } from "../state/db.js";
import { hasReportedUsage } from "../loop/metrics.js";
import { countTokens } from "./count-tokens.js";
import { recordMessageIds, waitForMessageIdBackfill } from "./message-ids.js";
import { storedMessagesToChat } from "./conversation-display-replay.js";
import { keptCallParts } from "../background/call-parts.js";
import { readCalls } from "../background/call-rows.js";
import { checkChatPart } from "../contracts/chat-frame.js";
import { unwrapOrThrow } from "../lib/result.js";
import { conversationView, groupTurnsOf, isGenuineUserStart } from "./conversation-view.js";
import {
    HARNESS_PROVIDER_NAMESPACE,
    INBOX_ITEM_KEY,
    MESSAGE_AUTHOR_KEY,
    SYNTHETIC_MESSAGE_KEY,
    contextRecordOf,
    envelopeMessage,
    messageAuthorOf,
    parseStoredMessageEnvelope,
    inboxItemOf,
    syntheticRecordMessage,
    turnStartOf,
    type StoredMessageEnvelope,
} from "./ai-sdk-message-storage.js";
import type { ChatMessage, MessagePart } from "../contracts/message.js";
import {
    conversationDisplayPart,
    envelopeDisplayMessages,
    isStoredSourcePart,
    parseStoredDisplayEnvelope,
    type ConversationUIMessage,
    type StoredDisplayEnvelope,
} from "./conversation-display-storage.js";

/** A resolved `ok(undefined)` ResultAsync — the empty/seed transaction step. */
function okVoid<E = DbError>(): ResultAsync<void, E> {
    return new ResultAsync(Promise.resolve(ok<undefined, E>(undefined)));
}

type MessageRow = {
    readonly seq: string;
    readonly message_envelope: unknown;
    readonly tokens: number;
};

/** One stored message, as returned by the display reads (`loadAll` and `loadPage`). */
export type StoredMessage = {
    readonly seq: number;
    readonly envelope: StoredMessageEnvelope;
    readonly message: ModelMessage;
    /**
     * The display projection of the group this row OPENED — present on the first
     * row of each written group and absent on every other row. The opening of a
     * turn, a round, a failure note, and a host-appended record are all groups.
     */
    readonly displayEnvelope?: StoredDisplayEnvelope;
    /**
     * What providers reported for the whole TURN this row completed — present
     * only on the last assistant row of an older turn that stored a rollup on its
     * rows. A later turn keeps its rollup on its {@link StoredMessage.turn}. Not a
     * per-row figure, and unrelated to the `tokens` count of the row
     * (see the `reported_usage` column comment in the state-init DDL).
     */
    readonly usage?: TokenUsageRollup;
    /**
     * The time that the whole TURN this row completed took, in milliseconds —
     * present only beside {@link StoredMessage.usage}, on the row of an older turn.
     */
    readonly durationMs?: number;
    /** The record of the chat turn that this user row opens. Present only on that row. */
    readonly turn?: StoredTurnRecord;
    /**
     * Who sent the user message of the append this row OPENED — present only on a
     * genuine-user-start row of a turn appended with one. A row written before the
     * column existed carries none, because no sender was ever recorded for it.
     */
    readonly author?: string;
    /**
     * When the store wrote this row: the START time of the append transaction,
     * thus every row of one append holds the same value, and `seq` alone orders
     * rows. The read sets it on every row, because the column is `NOT NULL`. It is
     * optional because a fake or a fixture builds a `StoredMessage` with no row
     * behind it.
     */
    readonly createdAt?: Date;
};

/**
 * One atomic group of rows: the exact provider-facing history, and the display
 * projection of what the user was shown.
 *
 * The two message projections are independent by design. `modelMessages` is what
 * the provider sees and the only input to token accounting; `displayMessages` is
 * what the transcript replays. Neither is derived from the other, and a failed
 * write commits neither.
 */
export type ConversationTurn = {
    /** Exact provider-facing history; token accounting and model reads use only this projection. */
    readonly modelMessages: readonly ModelMessage[];
    /** Complete ordered AI SDK UI messages recorded from the live display event stream. */
    readonly displayMessages: readonly ConversationUIMessage[];
    /**
     * Who sent the user message of this turn — the identity the host holds at the
     * append site. Stored on the FIRST row of the append, and only when that row
     * is a genuine user start: that row also carries the display projection, thus
     * the write and the transcript replay read one row under one rule. A record
     * append opens on a synthetic row, so it stores no author however a caller
     * spreads one in. The value is NUL-stripped on the way in, the same as the
     * envelope, because a `text` parameter carrying 0x00 fails the statement.
     */
    readonly author?: string;
    /**
     * The key of the group in its turn, stored on its first row. A turn workflow gives each group a key, thus a
     * write that runs again after its commit finds the key and stores nothing.
     */
    readonly key?: string;
};

/**
 * The append a host uses to record out-of-band work in a thread — an analysis
 * run's outcome, typically.
 *
 * Both projections are built here because a record has no live turn behind it:
 * no recorder observed it, so nothing else would produce its display projection,
 * and a record appended without one would be stored, read by the model, and
 * never shown. The harness owns the record-to-`system` mapping for the same
 * reason it owns the marker — a host that hand-assembled either could produce a
 * message the turn-boundary predicates fail to recognise.
 *
 * With `displayParts`, the display message holds those parts in place of the
 * text part, and the model message is still the record of `text`. The text then
 * stays for the model alone.
 */
export function conversationRecordTurn(text: string, displayParts?: readonly Exclude<MessagePart, { type: "text" }>[]): ConversationTurn {
    return {
        modelMessages: [syntheticRecordMessage(text)],
        displayMessages: [
            {
                id: randomUUID(),
                role: "system",
                parts:
                    displayParts !== undefined && displayParts.length > 0
                        ? displayParts.filter(isStoredSourcePart).map(conversationDisplayPart)
                        : [{ type: "text", text, state: "done" }],
            },
        ],
    };
}

/** The status of a chat turn: `open` while it runs, then its outcome. */
export type TurnStatus = "open" | "done" | "aborted" | "failed";

/** The close of a chat turn. It sets the outcome on the turn record, one time. */
export type TurnClose = {
    readonly status: Exclude<TurnStatus, "open">;
    /** The reason of a failure. */
    readonly reason?: string;
    /** A rollup that reports no quantity is stored as absent. */
    readonly turnUsage?: TokenUsageRollup;
    readonly turnDurationMs?: number;
    /** The note of a failure or of an abort, stored after the rounds. */
    readonly note?: ConversationTurn;
};

/**
 * One write of a chat turn. The opening adds the turn record, and a later write names the turn by
 * `startSeq`. The `never` members make a write with both keys fail to compile.
 */
export type TurnWrite = (
    | { readonly opening: ConversationTurn; readonly startSeq?: never; readonly rounds: readonly ConversationTurn[]; readonly close?: TurnClose }
    | { readonly startSeq: number; readonly opening?: never; readonly rounds: readonly ConversationTurn[]; readonly close?: TurnClose }
) & {
    /**
     * The release of the thread, in the transaction of the close. `items_waiting` keeps the turn open: the write stores
     * the groups, and it stores no close and no note. The turn then takes the items.
     */
    readonly release?: (client: TransactionQuerier) => ResultAsync<"released" | "items_waiting", DbError>;
    /** The inbox items of the turn. The write marks each one that it stores. Absent: the rows hold no item of a turn. */
    readonly items?: TurnItems;
    /** The id of the turn workflow, which the record of the turn keeps from its open. Absent: a turn with no workflow. */
    readonly turnId?: string;
};

/** The turn that took the items of a write, and the message that opened it. */
export type TurnItems = { readonly turnId: string; readonly openingItemId?: string };

export type TurnWriteResult =
    | {
          readonly kind: "written";
          /** The `seq` of the user row that opens the turn, which keys its turn record. */
          readonly startSeq: number;
          /** False when a release of the write found items in the inbox, thus the write stored no close. */
          readonly released?: boolean;
      }
    /** The message that opened the turn went back to the inbox before the first write, thus the write stored nothing. */
    | { readonly kind: "turn_gone" };

/** The turn record of a chat turn, as the display read gives it. */
export type StoredTurnRecord = {
    readonly status: TurnStatus;
    /** What started the turn: `user` or `notification`. Absent for a turn stored before the origin. */
    readonly origin?: string;
    /** The id of the turn workflow. Absent for a turn with no workflow, and for a turn stored before the id. */
    readonly turnId?: string;
    readonly reason?: string;
    readonly usage?: TokenUsageRollup;
    readonly durationMs?: number;
};

/**
 * The result of `retractLastTurn`. `retracted` carries `messages` — the number
 * of rows removed — so a caller can assert exactly what came off the tail. The
 * other two variants delete nothing and are distinct on purpose: `empty-thread`
 * had no rows at all, while `no-user-turn` had rows but none opening a turn —
 * anomalous data refused rather than silently emptied.
 */
export type RetractOutcome = { kind: "retracted"; messages: number } | { kind: "empty-thread" } | { kind: "no-user-turn" };

/** The read options of {@link ThreadHistory.loadRecent}. */
export type LoadRecentOptions = {
    /** Keep the first turn of the thread, the seed of a report thread, in front of the latest summary. */
    readonly keepFirstTurn?: boolean;
    /**
     * Read the rows up to this `seq` only. A row never changes after its write, thus a turn workflow that reads up
     * to the last row before its turn reads the same view on a replay.
     */
    readonly throughSeq?: number;
};

/** The options of {@link ThreadHistory.loadPage}. */
export type LoadPageOptions = {
    /** The cursor that the previous page gave. Absent for the newest page. */
    readonly before?: number;
    /** The maximum count of turns in the page. */
    readonly limit: number;
};

/** One page of the display read, as {@link ThreadHistory.loadPage} gives it. */
export type TurnPage = {
    /** The whole turns of the page, oldest-first. */
    readonly turns: StoredMessage[][];
    /** The cursor of the next older page, or `null` when the page holds the oldest row of the thread. */
    readonly before: number | null;
};

/**
 * The conversation message store. Two methods, by design — no generic row
 * insert (see the harness-thread-store spec). `threadId` is the conversation scope — one UI thread.
 */
export type ThreadHistory = {
    /**
     * Append one group, for example a record of a host — every message written in a
     * single transaction with a `seq` monotonically increasing per thread.
     */
    appendTurn(threadId: string, turn: ConversationTurn): ResultAsync<void, DbError>;
    /**
     * Write the groups of one chat turn in one transaction, after the rows that the thread holds.
     * A write with the opening adds the turn record, and a close changes only an `open` record.
     */
    writeTurn(threadId: string, write: TurnWrite): ResultAsync<TurnWriteResult, DbError>;
    /**
     * The view of the thread: the stored markers decide which rows a turn sends, and a thread with no
     * marker gives each row. The loop computes each request with the same rule.
     */
    loadRecent(threadId: string, options?: LoadRecentOptions): ResultAsync<ModelMessage[], DbError>;
    /**
     * Return a thread's messages oldest-first for UI display, grouped into turns.
     * It gives each row, and the view of the agent loop is `loadRecent`'s job.
     * It selects and parses every row of the thread, thus its work grows with the
     * thread. {@link ThreadHistory.loadPage} bounds that work.
     *
     * Grouped rather than flat because the grouping is what the read computes and
     * what a turn count means, and `.flat()` recovers the rows in `seq` order for
     * a display replay. The reverse does not hold: a flat return would make a
     * caller that wants the tail turn, or the newest N turns, re-find boundaries
     * this read already found.
     */
    loadAll(threadId: string): ResultAsync<StoredMessage[][], DbError>;
    /**
     * Return the newest whole turns of a thread for UI display, up to `limit` turns, oldest-first.
     * With `before`, it returns the newest whole turns below the turn that the cursor names.
     * The rows are the same as the rows of {@link ThreadHistory.loadAll}.
     *
     * The read selects and parses only the rows of its page, thus its work does not grow with
     * the turns before the page. The page edges inside the thread are turn starts, so the read
     * never truncates a turn, also for a cursor that is not a turn start: the turn of the cursor
     * row is then the newest turn of the page, and it is whole. The rows before the first turn
     * start make one group, and the group counts as a turn.
     *
     * The cursor is the `seq` of the opening row of the oldest turn of the page. A `seq` never
     * moves and a retract removes only the tail, thus a cursor stays correct across a later
     * append and a later retract. A `limit` that is not finite reads as 1, and each other
     * `limit` reads as its integer part with a minimum of 1.
     */
    loadPage(threadId: string, options: LoadPageOptions): ResultAsync<TurnPage, DbError>;
    /**
     * Return one message of a thread by its id, or `null` when no stored display message of the thread
     * has that id. The message equals the message with that id in the transcript replay of the whole
     * thread: the rounds of an assistant message are merged, and the turn record is folded.
     *
     * The recorded message ids (`cortex_message_ids`) find the row that holds the id through a primary
     * key. The read then selects only the rows of the turn of the message, thus its work grows with that
     * turn and not with the thread. A record before the first turn start belongs to a turn that starts
     * at the first row of the thread.
     *
     * Until the backfill of the message ids is complete, an id with no record falls back to a scan of
     * the display envelopes of the thread, which grows with the thread. After the completion, an id with
     * no record gives `null` and the read touches no row of `messages`.
     */
    loadMessage(threadId: string, messageId: string): ResultAsync<ChatMessage | null, DbError>;
    /**
     * Remove the thread's most recent turn — every row from the last
     * turn-start `seq` onward, and its turn record — in a single transaction.
     *
     * When the last turn goes, each earlier prefix stays byte-identical. A later
     * request never sees a changed earlier record, and only the last turn can go.
     *
     * Callers are assumed single-writer per thread (the host serializes turns);
     * the outcome's `messages` count lets a caller assert exactly what was
     * removed. A thread that has rows but no turn-start row is anomalous
     * data — refused as `no-user-turn` with nothing deleted, never emptied. An
     * empty thread reports `empty-thread`.
     */
    retractLastTurn(threadId: string): ResultAsync<RetractOutcome, DbError>;
    /**
     * The greatest `messages.seq` in the thread, or `null` when the thread holds
     * no messages. The read takes no lock: it reports the tail at the read
     * moment, and a concurrent append can move the tail one row later.
     *
     * `appendTurn` computes the same value under its lock to place the next row.
     * This read shares the table, not that statement. A lock here buys a caller
     * no guarantee, because the tail can move one append later without it.
     */
    latestSeq(threadId: string): ResultAsync<number | null, DbError>;
    /**
     * When the thread last moved — `MAX(messages.created_at)`, or `null` for a
     * thread with no rows. The thread's ACTIVITY clock, and deliberately not
     * `cortex_analysis_threads.updated_at`: a title rename bumps that column
     * too, so it cannot answer "has a turn settled since <time>".
     */
    latestTurnAt(threadId: string): ResultAsync<Date | null, DbError>;
    /**
     * The count of the thread turns that a person opened past `seq`. A caller
     * reads it as the new work of the thread past an anchor.
     *
     * The unit is a turn, not a row. One turn writes a user row, an assistant
     * row for each step, and a tool row for each result. Thus a row count of one
     * span reports the shape of a turn, not the count of the asks.
     *
     * A seq comparison alone reports even less. An anchor taken during a turn
     * sits below the rows of that same turn, thus the difference never reads as
     * zero again.
     *
     * The count reads {@link USER_TURN_START_SQL}, the predicate the turn
     * grouping and the tail retraction already cut on, narrowed to the turns of a
     * person. Thus the count and the grouping cannot drift. A synthetic nudge of
     * the loop, a record of the host, a later message of a turn, and a wake turn
     * are no new turn of a person. Thus none of them adds to the count.
     */
    countUserTurnsAfter(threadId: string, seq: number): ResultAsync<number, DbError>;
};

/**
 * {@link isGenuineUserStart} (`conversation-view.ts`) expressed over a stored
 * `message_envelope` — the boundary of a thread stored before the turn-start marker.
 *
 * Interpolating here, and only here, is safe: both interpolated values are
 * module constants shared with the TypeScript predicate, never caller input, so
 * there is no injection surface — and a bound parameter cannot express a JSON
 * path anyway. `IS DISTINCT FROM` (not `<> 'true'`) because `->>` yields NULL on
 * every message that carries no `providerOptions` at all, which is nearly all of
 * them; a plain inequality would discard them.
 */
const GENUINE_USER_START_SQL = `message_envelope->'message'->>'role' = 'user'
                         AND message_envelope->'message'->'providerOptions'->'${HARNESS_PROVIDER_NAMESPACE}'->>'${SYNTHETIC_MESSAGE_KEY}' IS DISTINCT FROM 'true'`;

/** The row is no later user message of a turn: it carries neither the key of an inbox item nor its own author. */
const NOT_LATER_MESSAGE_SQL = `message_envelope->'message'->'providerOptions'->'${HARNESS_PROVIDER_NAMESPACE}'->'${INBOX_ITEM_KEY}' IS NULL
                         AND message_envelope->'message'->'providerOptions'->'${HARNESS_PROVIDER_NAMESPACE}'->'${MESSAGE_AUTHOR_KEY}' IS NULL`;

/** No row with the turn-start marker comes before the row, thus a genuine user row is the start of an older turn. */
const NO_MARKED_ROW_BEFORE_SQL = `NOT EXISTS (SELECT 1 FROM messages marked
                          WHERE marked.thread_id = messages.thread_id AND marked.turn_origin IS NOT NULL AND marked.seq < messages.seq)`;

/**
 * {@link turnStarts} (`conversation-view.ts`) over the stored rows: a row with the turn-start marker, or a genuine user
 * row that no marked row precedes. `turn_origin` holds the marker of the envelope, and the partial index on it finds a
 * marked row in one probe. Each statement names the table `messages` with no alias, thus the fragment can qualify it.
 */
const TURN_START_SQL = `(messages.turn_origin IS NOT NULL OR (${GENUINE_USER_START_SQL} AND ${NOT_LATER_MESSAGE_SQL} AND ${NO_MARKED_ROW_BEFORE_SQL}))`;

/** {@link TURN_START_SQL} for a turn that a person opened. A wake turn is no new work of a person. */
const USER_TURN_START_SQL = `(messages.turn_origin = 'user' OR (${GENUINE_USER_START_SQL} AND ${NOT_LATER_MESSAGE_SQL} AND ${NO_MARKED_ROW_BEFORE_SQL}))`;

/**
 * Serialize a message's storage envelope, dropping NUL from every string it
 * carries ({@link stripNulCharacters}).
 *
 * A stored NUL does not break the insert on a `json` column, nor the whole-row
 * reads — it breaks {@link GENUINE_USER_START_SQL}, whose JSON operators refuse
 * to walk a document containing one, so a single poisoned row would make the
 * thread's tail unretractable. The loop already strips NUL where it builds a
 * tool result, so this scrubs nothing on the harness's own path; it holds the
 * invariant for every other writer.
 *
 * The replacer sees values, not keys — the same accepted limit as the loop's.
 */
function serializeEnvelope(message: ModelMessage): string {
    return JSON.stringify(envelopeMessage(message), (_key, value: unknown) => (typeof value === "string" ? stripNulCharacters(value) : value));
}

type ThreadInstruments = {
    readonly totalTokens: Histogram;
    readonly turnsEvicted: Histogram;
};

let instruments: ThreadInstruments | undefined;

function getInstruments(): ThreadInstruments {
    if (instruments === undefined) {
        const meter = metrics.getMeter("cortex.harness.memory");
        instruments = {
            totalTokens: meter.createHistogram("cortex.harness.thread.total_tokens", {
                description: "Total estimated token count of the rows of a conversation thread, sampled on every loadRecent",
                unit: "{token}",
            }),
            turnsEvicted: meter.createHistogram("cortex.harness.thread.turns_evicted", {
                description: "Conversation turns of which the view of loadRecent holds no message",
                unit: "{turn}",
            }),
        };
    }
    return instruments;
}

/**
 * Drop the memoized instruments so the next `loadRecent` rebinds to a
 * freshly-registered `MeterProvider`. Test-only.
 */
export function __resetThreadHistoryMetricsForTest(): void {
    instruments = undefined;
}

/**
 * Serialize the writes of one thread — without the lock, two transactions can
 * both read the same MAX(seq) and collide on the (thread_id, seq) primary key.
 * Released automatically at COMMIT/ROLLBACK.
 */
function lockThread(client: TransactionQuerier, threadId: string, op: string): ResultAsync<void, DbError> {
    return tryQuery(`${op}.lock`, () => client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [threadId])).map(() => undefined);
}

/** The `seq` of the next row of the thread. Read it under {@link lockThread}. */
function nextSeq(client: TransactionQuerier, threadId: string, op: string): ResultAsync<number, DbError> {
    return tryQuery(`${op}.maxSeq`, async () => {
        const { rows } = await client.query<{ max_seq: string }>("SELECT COALESCE(MAX(seq), -1)::text AS max_seq FROM messages WHERE thread_id = $1", [
            threadId,
        ]);
        return Number(presentFirst(rows, "the max-seq row").max_seq) + 1;
    });
}

/** Insert the rows of one group, from `startSeq` on. */
function insertGroup(client: TransactionQuerier, threadId: string, startSeq: number, group: ConversationTurn, op: string): ResultAsync<void, DbError> {
    const { modelMessages: messages, displayMessages, author, key } = group;
    // The display projection rides the group's FIRST row, so one SELECT of a
    // thread's rows yields every envelope in order with no join and no grouping.
    // Whichever row that is — a genuine user message opening a turn, or the lone
    // record row of an out-of-band append — is the row a tail retraction removes
    // the envelope with, because it is the row the projection describes.
    const displayEnvelope = displayMessages.length > 0 ? storedJson(envelopeDisplayMessages(displayMessages)) : null;
    // The author rides the row the display projection rides, and only when that
    // row is a message a person actually sent — an assistant row, a tool row,
    // and the synthetic opening row of a record append are not. NUL is dropped
    // rather than refused: a 0x00 byte in a `text` parameter fails the
    // statement, and one byte in a label would roll the whole turn back.
    const turnAuthor = author === undefined ? null : stripNulCharacters(author);
    const authorRow = messages[0] !== undefined && isGenuineUserStart(messages[0]) ? 0 : -1;
    // A user message that a turn took after its opening names its own author.
    const authorOf = (message: ModelMessage, i: number): string | null => {
        const own = messageAuthorOf(message);
        if (own !== undefined) return stripNulCharacters(own);
        return i === authorRow ? turnAuthor : null;
    };
    // Insert the group's messages in order. Each insert chains off the
    // prior so the first `err` short-circuits — and `withTransaction`
    // re-throws it to force ROLLBACK (a returned `err` that does not
    // reach `withTransaction` would COMMIT silently).
    const inserted = messages.reduce(
        (chain, message, i) =>
            chain.andThen(() =>
                tryMutation(`${op}.insert`, () =>
                    client.query(
                        // `message_envelope::json`, never `::jsonb`; `display_envelope::jsonb`,
                        // never `::json` — see the column comments in the state-init DDL.
                        `INSERT INTO messages (thread_id, seq, message_envelope, display_envelope, tokens, author, round_key, turn_origin)
                     VALUES ($1, $2, $3::json, $4::jsonb, $5, $6, $7, $8)
                     ON CONFLICT (thread_id, seq) DO UPDATE
                       SET message_envelope = EXCLUDED.message_envelope,
                           display_envelope = EXCLUDED.display_envelope,
                           tokens = EXCLUDED.tokens,
                           author = EXCLUDED.author,
                           round_key = EXCLUDED.round_key,
                           turn_origin = EXCLUDED.turn_origin`,
                        [
                            threadId,
                            startSeq + i,
                            serializeEnvelope(message),
                            i === 0 ? displayEnvelope : null,
                            countTokens(message.content),
                            authorOf(message, i),
                            i === 0 ? (key ?? null) : null,
                            turnStartOf(message) ?? null,
                        ],
                    ),
                ).map(() => undefined),
            ),
        okVoid(),
    );
    // The ids ride the same transaction as the rows, after the rows of the group: a failed record write rolls the group back.
    return displayEnvelope === null || messages.length === 0
        ? inserted
        : inserted.andThen(() => recordMessageIds(client, threadId, startSeq, displayEnvelope, op));
}

/** Move `cortex_analysis_threads.updated_at` forward inside the write transaction. */
function touchThread(client: TransactionQuerier, threadId: string, op: string): ResultAsync<void, DbError> {
    // Thread listings sort on `cortex_analysis_threads.updated_at`, and
    // the only other writer of it is the title update — so without this
    // touch "most recently updated" degrades to "most recently created
    // or renamed" and an actively-used older thread sorts last. Writing
    // it from here (a row the thread store otherwise owns) buys the
    // guarantee for every host with no wiring, and inside the turn's own
    // transaction there is no window where the rows exist but the thread
    // reads stale.
    //
    // The breadcrumb is never worth the turn: the touch may fail without
    // failing the append, and affecting zero rows is equally normal — a
    // thread with no metadata row, or a soft-deleted one this leaves
    // alone rather than reviving (every other writer of the table filters
    // the tombstone too). Tolerating the failure takes the savepoint, not
    // just the swallowed `err`: Postgres poisons a transaction at its
    // first failed statement and downgrades the eventual COMMIT to a
    // ROLLBACK — without a rewind point the turn's inserts would go with
    // it, and silently, since that COMMIT still reports success.
    //
    // `GREATEST(updated_at, clock_timestamp())` because `NOW()` is
    // transaction-START time while this transaction has since waited on
    // the advisory lock and spent a round trip per message: a title update
    // that began later can already have stamped a newer `updated_at`, and
    // a plain assignment would rewind it. Activity only ever moves the
    // timestamp forward.
    return tryMutation(`${op}.touchThread.savepoint`, () => client.query("SAVEPOINT touch_thread"))
        .andThen(() =>
            tryMutation(`${op}.touchThread`, () =>
                client.query(
                    `UPDATE cortex_analysis_threads
                        SET updated_at = GREATEST(updated_at, clock_timestamp())
                      WHERE thread_id = $1 AND deleted_at IS NULL`,
                    [threadId],
                ),
            ),
        )
        .map(() => undefined)
        .orElse(() =>
            // Rewind to before the touch so the transaction is usable again
            // and the write commits. The savepoint stays open on each path, and
            // COMMIT releases it with what a caller writes after the touch.
            tryMutation(`${op}.touchThread.rewind`, () => client.query("ROLLBACK TO SAVEPOINT touch_thread"))
                .map(() => undefined)
                .orElse(() => okVoid()),
        );
}

/** The `seq` of the first row of a group that a write stored before, by the key of the group. */
function storedGroupSeq(client: TransactionQuerier, threadId: string, key: string | undefined, op: string): ResultAsync<number | undefined, DbError> {
    if (key === undefined) return okAsync(undefined);
    return tryQuery(`${op}.storedKey`, async () => {
        const { rows } = await client.query<{ seq: string }>("SELECT seq::text AS seq FROM messages WHERE thread_id = $1 AND round_key = $2", [threadId, key]);
        const row = rows[0];
        return row === undefined ? undefined : Number(row.seq);
    });
}

/** Add the `open` record of a turn. The upsert replaces a record whose rows are gone, because the opening row holds its key now. */
function openTurnRecord(
    client: TransactionQuerier,
    threadId: string,
    startSeq: number,
    origin: string | undefined,
    turnId: string | undefined,
): ResultAsync<void, DbError> {
    return tryMutation("thread-history.writeTurn.openRecord", () =>
        client.query(
            `INSERT INTO cortex_thread_turns (thread_id, start_seq, status, origin, turn_id)
             VALUES ($1, $2, 'open', $3, $4)
             ON CONFLICT (thread_id, start_seq) DO UPDATE
               SET status = 'open', reason = NULL, reported_usage = NULL, turn_duration_ms = NULL, opened_at = NOW(), closed_at = NULL,
                   origin = EXCLUDED.origin, turn_id = EXCLUDED.turn_id`,
            [threadId, startSeq, origin ?? null, turnId ?? null],
        ),
    ).map(() => undefined);
}

/** Set the outcome of a turn record that is still `open`, thus a second close changes nothing. */
function closeTurnRecord(client: TransactionQuerier, threadId: string, startSeq: number, close: TurnClose): ResultAsync<void, DbError> {
    // The predicate of the loop decides whether a rollup reported a quantity, thus the two cannot drift.
    const rollup = hasReportedUsage(close.turnUsage) ? JSON.stringify(close.turnUsage) : null;
    return tryMutation("thread-history.writeTurn.closeRecord", () =>
        client.query(
            `UPDATE cortex_thread_turns
                SET status = $3, reason = $4, reported_usage = $5::jsonb, turn_duration_ms = $6, closed_at = NOW()
              WHERE thread_id = $1 AND start_seq = $2 AND status = 'open'`,
            [threadId, startSeq, close.status, close.reason === undefined ? null : stripNulCharacters(close.reason), rollup, close.turnDurationMs ?? null],
        ),
    ).map(() => undefined);
}

/** The columns of a display-read row, and the join that the turn record needs. Both display reads select them. */
const STORED_ROW_COLUMNS = `messages.seq::text AS seq, messages.message_envelope, messages.display_envelope, messages.reported_usage,
                messages.turn_duration_ms::text AS turn_duration_ms, messages.author, messages.created_at,
                turns.status AS turn_status, turns.reason AS turn_reason, turns.reported_usage AS turn_usage, turns.origin AS turn_origin_record,
                turns.turn_id AS turn_record_id,
                turns.turn_duration_ms::text AS turn_record_duration_ms`;
function storedRowFrom(turnJoinBounds = ""): string {
    return `FROM messages
         LEFT JOIN cortex_thread_turns turns ON turns.thread_id = messages.thread_id AND turns.start_seq = messages.seq${turnJoinBounds}`;
}

type StoredRow = {
    seq: string;
    message_envelope: unknown;
    display_envelope: unknown;
    // pg parses a `jsonb` column into a JS value. The cast on the way out is
    // sound because each writer of the two usage columns stores a
    // `TokenUsageRollup`, and null is preserved as null by the spread in
    // `toStoredMessage` rather than read as a rollup.
    reported_usage: TokenUsageRollup | null;
    // The driver hands a bigint back as text, and the `::text` cast in
    // `STORED_ROW_COLUMNS` says so. `Number` makes the crossing in one place —
    // the way every other read of a bigint column in this module does.
    turn_duration_ms: string | null;
    author: string | null;
    // The driver hands a `TIMESTAMPTZ` back as a `Date`, and the column is
    // NOT NULL, thus every row of a display read holds a time.
    created_at: Date;
    // The CHECK constraint of the column holds the value to the four statuses.
    turn_status: TurnStatus | null;
    turn_origin_record: string | null;
    turn_record_id: string | null;
    turn_reason: string | null;
    turn_usage: TokenUsageRollup | null;
    turn_record_duration_ms: string | null;
};

/** The largest `bigint`, the bound of a cursor that the caller did not give. */
const MAX_SEQ = "9223372036854775807";
/** The smallest `bigint`, below every `seq`. */
const MIN_SEQ = "'-9223372036854775808'";
const PAGE_LOWER_BOUND = `COALESCE((SELECT seq FROM page_lower), ${MIN_SEQ}::bigint)`;
const PAGE_UPPER_BOUND = `COALESCE((SELECT seq FROM page_upper), ${MAX_SEQ}::bigint)`;
const TURN_LOWER_BOUND = `COALESCE((SELECT seq FROM turn_lower), ${MIN_SEQ}::bigint)`;
const TURN_UPPER_BOUND = `COALESCE((SELECT seq FROM turn_upper), ${MAX_SEQ}::bigint)`;

/**
 * The statement of one page of the display read (`$1` thread, `$2` cursor or `NULL`, `$3` limit).
 *
 * One statement reads one snapshot, thus an append or a retract cannot add a turn between the
 * read of the page edges and the read of the rows. The parts:
 *
 * - `page_walk`: a walk down from the cursor, one row for each step, that counts the turn starts
 *   and stops at the `$3`-th. Each step is a `LIMIT 1` read of the primary key `(thread_id, seq)`
 *   that evaluates the start predicate in the select list.
 * - `page_lower`: the row where the walk reached `$3` starts, else `NULL`. A page that is not
 *   full reaches the start of the thread and holds the rows before the first turn start.
 * - `page_climb` and `page_upper`: a walk up from the cursor to the first turn start at or above
 *   it, else `NULL`. For a cursor that a page gave this is the cursor row. For a cursor inside a
 *   turn it is the start of the next turn, thus the turn of the cursor stays whole.
 * - `page_next`: `page_lower` when a row lies below it. The `EXISTS` reads no envelope.
 *
 * The start predicate is never a `WHERE` condition of a scan that has an `ORDER BY` and a `LIMIT`.
 * The planner has no statistics for a JSON path, so it estimates that very few rows match. It then
 * chooses a bitmap scan and a sort of each row of the thread, and it evaluates the predicate on the
 * envelope of each row (a tool result can be many KB). A walk of `LIMIT 1` reads of the key does
 * not depend on that estimate, and its work grows with the rows of the page.
 *
 * An absent cursor, `page_lower`, and `page_upper` each become a `bigint` extreme through
 * `COALESCE`, never a `NULL` in a comparison: `seq >= NULL` matches no row, and a form such as
 * `($2 IS NULL OR seq < $2)` is a filter, which would visit each newer row. Each bound is an
 * index condition on `(thread_id, seq)`. The join to the turn records carries the same bounds,
 * because the planner estimates a bounded range as a fixed fraction of the thread and then reads
 * each turn record of the thread through a hash join.
 */
const PAGE_SQL = `WITH RECURSIVE page_walk(seq, starts) AS (
           SELECT COALESCE($2::bigint, ${MAX_SEQ}::bigint), 0::bigint
           UNION ALL
           SELECT below.seq, page_walk.starts + below.is_start::int
             FROM page_walk
            CROSS JOIN LATERAL (
              SELECT messages.seq, COALESCE(${TURN_START_SQL}, false) AS is_start FROM messages
               WHERE messages.thread_id = $1 AND messages.seq < page_walk.seq
               ORDER BY messages.seq DESC
               LIMIT 1
            ) below
            WHERE page_walk.starts < $3::bigint
         ),
         page_lower AS (
           SELECT (SELECT page_walk.seq FROM page_walk WHERE page_walk.starts = $3::bigint) AS seq
         ),
         page_climb(seq, is_start) AS (
           SELECT above.seq, above.is_start FROM (
             SELECT messages.seq, COALESCE(${TURN_START_SQL}, false) AS is_start FROM messages
              WHERE messages.thread_id = $1 AND messages.seq >= COALESCE($2::bigint, ${MAX_SEQ}::bigint)
              ORDER BY messages.seq ASC
              LIMIT 1
           ) above
           UNION ALL
           SELECT above.seq, above.is_start
             FROM page_climb
            CROSS JOIN LATERAL (
              SELECT messages.seq, COALESCE(${TURN_START_SQL}, false) AS is_start FROM messages
               WHERE messages.thread_id = $1 AND messages.seq > page_climb.seq
               ORDER BY messages.seq ASC
               LIMIT 1
            ) above
            WHERE NOT page_climb.is_start
         ),
         page_upper AS (
           SELECT page_climb.seq FROM page_climb WHERE page_climb.is_start
         ),
         page_next AS (
           SELECT page_lower.seq FROM page_lower
            WHERE page_lower.seq IS NOT NULL
              AND EXISTS (SELECT 1 FROM messages WHERE thread_id = $1 AND seq < page_lower.seq)
         )
         SELECT ${STORED_ROW_COLUMNS}, (SELECT seq::text FROM page_next) AS next_before
         ${storedRowFrom(` AND turns.start_seq >= ${PAGE_LOWER_BOUND} AND turns.start_seq < ${PAGE_UPPER_BOUND}`)}
         WHERE messages.thread_id = $1
           AND messages.seq >= ${PAGE_LOWER_BOUND}
           AND messages.seq < ${PAGE_UPPER_BOUND}
         ORDER BY messages.seq ASC`;

/**
 * The statement of the turn of one message (`$1` thread, `$2` the message id as text, `$3` the `jsonb` array that holds
 * an object of the message id).
 *
 * - `hit`: the `seq` of the first row that holds the id. The recorded id is one read of the primary key of
 *   `cortex_message_ids`. The second branch is the fallback for an older row that has no record. Two conditions that do
 *   not depend on the outer row gate it: no record of the id, and a backfill that is not complete. Postgres runs each
 *   one time as an init plan, so a recorded id or a complete backfill never starts the scan of `messages`. The fallback
 *   walks the primary key forward for the thread and stops at the first match, so its work grows with the thread. The
 *   `MATERIALIZED` keyword keeps the planner from folding the read into the later scans. The turn starts at the first
 *   row, because the rounds of one message share the turn.
 * - `turn_lower`: the first turn start at or below that row, in one backward scan of the primary key that stops at the
 *   first match. A thread with no start below the row has no lower bound, thus the read starts at its first row.
 * - `turn_upper`: the first turn start above the row, in one forward scan.
 *
 * A recursive walk of one `LIMIT 1` read for each row, as in {@link PAGE_SQL}, finds the same bounds, but each step is a
 * new descent of the index, about four times the time on a long turn. The page walk needs its steps to count the turns,
 * and this read counts nothing.
 *
 * A bound that no scan found becomes a `bigint` extreme through `COALESCE`, and the join to the turn records carries the
 * bounds, for the reasons that {@link PAGE_SQL} gives.
 */
const MESSAGE_TURN_SQL = `WITH hit AS MATERIALIZED (
           SELECT cortex_message_ids.seq FROM cortex_message_ids
            WHERE cortex_message_ids.thread_id = $1 AND cortex_message_ids.message_id = $2::text
           UNION ALL
           (SELECT messages.seq FROM messages
             WHERE NOT EXISTS (SELECT 1 FROM cortex_message_ids WHERE thread_id = $1 AND message_id = $2::text)
               AND NOT EXISTS (SELECT 1 FROM cortex_message_id_backfill WHERE completed_at IS NOT NULL)
               AND messages.thread_id = $1
               AND (messages.display_envelope -> 'messages') @> $3::jsonb
             ORDER BY messages.seq ASC
             LIMIT 1)
         ),
         turn_lower AS (
           SELECT messages.seq FROM messages
            WHERE messages.thread_id = $1 AND messages.seq <= (SELECT min(hit.seq) FROM hit) AND ${TURN_START_SQL}
            ORDER BY messages.seq DESC
            LIMIT 1
         ),
         turn_upper AS (
           SELECT messages.seq FROM messages
            WHERE messages.thread_id = $1 AND messages.seq > (SELECT min(hit.seq) FROM hit) AND ${TURN_START_SQL}
            ORDER BY messages.seq ASC
            LIMIT 1
         )
         SELECT ${STORED_ROW_COLUMNS}
         ${storedRowFrom(` AND turns.start_seq >= ${TURN_LOWER_BOUND} AND turns.start_seq < ${TURN_UPPER_BOUND}`)}
         WHERE messages.thread_id = $1
           AND EXISTS (SELECT 1 FROM hit)
           AND messages.seq >= ${TURN_LOWER_BOUND}
           AND messages.seq < ${TURN_UPPER_BOUND}
         ORDER BY messages.seq ASC`;

/** The limit that the page statement receives: an integer, at least 1, and a bigint-safe size. */
function pageLimit(limit: number): number {
    return Number.isFinite(limit) ? Math.min(Math.max(1, Math.trunc(limit)), Number.MAX_SAFE_INTEGER) : 1;
}

/**
 * Create a `ThreadHistory` bound to a Postgres pool — a factory closure
 * capturing `pool` (dependency injection per the harness-durable-runtime spec). The `messages` table is
 * provisioned by the project's state-init DDL.
 *
 * `logger` serves exactly one purpose: reporting a stored display part the
 * current vocabulary had to drop. It is optional because the read returns the
 * same messages either way — the drop reports a deploy, not a failed read — and
 * requiring it would break every call site over a diagnostic.
 */
/** What this module reads of the pool: the direct `query` plus the transactional `connect`. */
type ThreadHistoryPool = Querier & Connectable;

/** `appendTurn` inside the transaction of the caller, thus another write of the caller commits with the turn or not at all. */
export function appendTurnIn(client: TransactionQuerier, threadId: string, turn: ConversationTurn): ResultAsync<void, DbError> {
    if (turn.modelMessages.length === 0) return okVoid();
    return lockThread(client, threadId, "thread-history.appendTurn")
        .andThen(() => nextSeq(client, threadId, "thread-history.appendTurn"))
        .andThen((startSeq) => insertGroup(client, threadId, startSeq, turn, "thread-history.appendTurn"))
        .andThen(() => touchThread(client, threadId, "thread-history.appendTurn"));
}

export function createThreadHistory(pool: ThreadHistoryPool, logger?: Logger): ThreadHistory {
    function appendTurn(threadId: string, turn: ConversationTurn): ResultAsync<void, DbError> {
        if (turn.modelMessages.length === 0) return okVoid();
        return withTransaction(pool, "thread-history.appendTurn", (client) => appendTurnIn(client, threadId, turn));
    }

    function writeTurn(threadId: string, write: TurnWrite): ResultAsync<TurnWriteResult, DbError> {
        const opened = [...(write.opening === undefined ? [] : [write.opening]), ...write.rounds];
        return withTransaction(pool, "thread-history.writeTurn", (client) =>
            lockThread(client, threadId, "thread-history.writeTurn")
                // One transaction stores each group of a write, thus a stored first group means a stored write.
                .andThen(() => storedGroupSeq(client, threadId, (opened[0] ?? write.close?.note)?.key, "thread-history.writeTurn"))
                .andThen((storedSeq) => {
                    if (storedSeq !== undefined)
                        return okAsync<TurnWriteResult, DbError>({ kind: "written", startSeq: write.opening === undefined ? write.startSeq : storedSeq });
                    if (write.close === undefined || write.release === undefined) return writeGroups(client, write.close);
                    return write
                        .release(client)
                        .andThen((released) =>
                            released === "released"
                                ? writeGroups(client, write.close)
                                : writeGroups(client, undefined).map((result): TurnWriteResult =>
                                      result.kind === "written" ? { ...result, released: false } : result,
                                  ),
                        );
                }),
        );

        function writeGroups(client: TransactionQuerier, close: TurnClose | undefined): ResultAsync<TurnWriteResult, DbError> {
            const written = [...opened, ...(close?.note === undefined ? [] : [close.note])];
            return storedItems(client, written).andThen((groups) =>
                groups === "turn_gone" ? okAsync<TurnWriteResult, DbError>({ kind: "turn_gone" }) : storeGroups(client, close, groups),
            );
        }

        /**
         * Mark the items of the groups as stored, and drop the message of each item that the turn no longer holds. A stop
         * of the turn from a different process returned that item to the inbox, and the next turn takes it.
         */
        function storedItems(client: TransactionQuerier, groups: readonly ConversationTurn[]): ResultAsync<readonly ConversationTurn[] | "turn_gone", DbError> {
            const items = write.items;
            if (items === undefined) return okAsync(groups);
            const shown = groups.flatMap((group) => group.modelMessages.flatMap((message) => inboxItemOf(message)?.id ?? []));
            const opening = write.opening === undefined ? undefined : items.openingItemId;
            if (shown.length === 0 && opening === undefined) return okAsync(groups);
            return tryMutation("thread-history.storedItems", async () => {
                // The opening message can still be new when the turn took no item before its first write. A stop that
                // returned it made it an item that wakes nothing, and a withdraw or a different turn leaves it unmatched.
                if (opening !== undefined) {
                    const opener = await client.query(
                        `UPDATE cortex_inbox_items SET state = 'taken', taken_by_turn = $2, taken_at = COALESCE(taken_at, clock_timestamp()), stored_at = clock_timestamp()
                          WHERE item_id = $1 AND ((state = 'taken' AND taken_by_turn = $2) OR (state = 'new' AND wake))`,
                        [opening, items.turnId],
                    );
                    // A late write of a turn whose message a stop returned opens no turn: the next turn of the user takes the message.
                    if ((opener.rowCount ?? 0) === 0) return "turn_gone" as const;
                }
                if (shown.length === 0) return groups;
                const { rows } = await client.query<{ item_id: string }>(
                    `UPDATE cortex_inbox_items SET stored_at = clock_timestamp()
                      WHERE item_id = ANY($1::text[]) AND taken_by_turn = $2 AND state = 'taken' RETURNING item_id`,
                    [shown, items.turnId],
                );
                const held = new Set(rows.map((row) => row.item_id));
                const returned = new Set(shown.filter((id) => !held.has(id)));
                if (returned.size === 0) return groups;
                return groups.map((group) => ({
                    ...group,
                    modelMessages: group.modelMessages.filter(
                        (message) => !returned.has(inboxItemOf(message)?.id ?? "") && !returned.has(contextRecordOf(message)?.inboxItemId ?? ""),
                    ),
                    displayMessages: group.displayMessages.filter((message) => !returned.has(message.id)),
                }));
            });
        }

        function storeGroups(
            client: TransactionQuerier,
            close: TurnClose | undefined,
            groups: readonly ConversationTurn[],
        ): ResultAsync<TurnWriteResult, DbError> {
            return nextSeq(client, threadId, "thread-history.writeTurn").andThen((firstSeq) => {
                const startSeq = write.opening === undefined ? write.startSeq : firstSeq;
                const steps: (() => ResultAsync<void, DbError>)[] = [];
                let seq = firstSeq;
                for (const [index, group] of groups.entries()) {
                    const groupSeq = seq;
                    seq += group.modelMessages.length;
                    steps.push(() => insertGroup(client, threadId, groupSeq, group, "thread-history.writeTurn"));
                    if (index === 0 && write.opening !== undefined) {
                        const first = write.opening.modelMessages[0];
                        const origin = first === undefined ? undefined : turnStartOf(first);
                        steps.push(() => openTurnRecord(client, threadId, startSeq, origin, write.turnId));
                    }
                }
                if (close !== undefined) steps.push(() => closeTurnRecord(client, threadId, startSeq, close));
                if (write.opening !== undefined || close !== undefined) steps.push(() => signalThreads(client, [threadId], "turn"));
                steps.push(() => touchThread(client, threadId, "thread-history.writeTurn"));
                return steps.reduce((chain, step) => chain.andThen(step), okVoid()).map((): TurnWriteResult => ({ kind: "written", startSeq }));
            });
        }
    }

    function loadRecent(threadId: string, options?: LoadRecentOptions): ResultAsync<ModelMessage[], DbError> {
        return tryQuery("thread-history.loadRecent", async () => {
            const { rows } = await pool.query<MessageRow>(
                // ORDER BY must qualify `messages.seq` — a bare `seq` would bind to the
                // `seq::text AS seq` output alias (Postgres resolves an unqualified
                // ORDER BY name to the output column), sorting the bigint as text:
                // "10" before "2". Scrambled order splits a tool-call/tool-result pair
                // across an intervening turn. The qualified name forces the bigint column.
                //
                // `reported_usage` is deliberately NOT selected. The metric reads the
                // `tokens` estimate that every row carries, and a turn that reported
                // nothing has no rollup at all. The two are different measurements
                // sharing a unit; see the column comments.
                `SELECT seq::text AS seq, message_envelope, tokens
         FROM messages WHERE thread_id = $1 AND ($2::bigint IS NULL OR messages.seq <= $2::bigint) ORDER BY messages.seq ASC`,
                [threadId, options?.throughSeq ?? null],
            );
            const parsed = rows.map((row, index) => ({
                index,
                message: parseStoredMessageEnvelope(row.message_envelope, `${threadId}/${row.seq}`).message,
                tokens: row.tokens,
            }));

            const view = conversationView(
                parsed.map((row) => row.message),
                options ?? {},
            );
            const held = new Set(view.sources);
            const turns = groupTurnsOf(parsed, (row) => row.message);
            const turnsLeftOut = turns.filter((turn) => !turn.some((row) => held.has(row.index))).length;

            const { totalTokens, turnsEvicted } = getInstruments();
            const attributes = { eviction: turnsLeftOut > 0 };
            totalTokens.record(
                parsed.reduce((sum, row) => sum + row.tokens, 0),
                attributes,
            );
            turnsEvicted.record(turnsLeftOut, attributes);

            return view.messages;
        });
    }

    // A display read is turn-bounded, not row-bounded. A serial-tool assistant
    // turn is persisted as one row per step (plus its tool_result rows), so a
    // row-windowed read could split a turn and truncate the trailing report
    // card or text out of what the UI fetches. Both reads group rows into turns,
    // so a turn always reloads intact.

    // Spread rather than `usage: r.reported_usage ?? undefined`, so a row with
    // no rollup carries no `usage` KEY at all — absent, not present-and-undefined.
    // The duration and the author obey the same rule, each from its own column.
    // The creation time is unconditional: its column is NOT NULL, thus it has no
    // absence to represent.
    async function toStoredMessage(threadId: string, r: StoredRow): Promise<StoredMessage> {
        const envelope = parseStoredMessageEnvelope(r.message_envelope, `${threadId}/${r.seq}`);
        const displayEnvelope =
            r.display_envelope == null ? undefined : await parseStoredDisplayEnvelope(r.display_envelope, `${threadId}/${r.seq}/display`, logger);
        const row: {
            seq: number;
            envelope: typeof envelope;
            message: StoredMessage["message"];
            displayEnvelope?: StoredMessage["displayEnvelope"];
            createdAt: Date;
            usage?: TokenUsageRollup;
            durationMs?: number;
            author?: string;
            turn?: { status: TurnStatus; origin?: string; turnId?: string; reason?: string; usage?: TokenUsageRollup; durationMs?: number };
        } = {
            seq: Number(r.seq),
            envelope,
            message: envelope.message,
            displayEnvelope,
            createdAt: r.created_at,
        };
        if (r.reported_usage !== null) row.usage = r.reported_usage;
        if (r.turn_duration_ms !== null) row.durationMs = Number(r.turn_duration_ms);
        if (r.author !== null) row.author = r.author;
        if (r.turn_status !== null) {
            const turn: { status: TurnStatus; origin?: string; turnId?: string; reason?: string; usage?: TokenUsageRollup; durationMs?: number } = {
                status: r.turn_status,
            };
            if (r.turn_origin_record !== null) turn.origin = r.turn_origin_record;
            if (r.turn_record_id !== null) turn.turnId = r.turn_record_id;
            if (r.turn_reason !== null) turn.reason = r.turn_reason;
            if (r.turn_usage !== null) turn.usage = r.turn_usage;
            if (r.turn_record_duration_ms !== null) turn.durationMs = Number(r.turn_record_duration_ms);
            row.turn = turn;
        }
        return row;
    }

    async function toTurns(threadId: string, rows: readonly StoredRow[]): Promise<StoredMessage[][]> {
        const stored = await withBackgroundCalls(await Promise.all(rows.map((row) => toStoredMessage(threadId, row))));
        return groupTurnsOf(stored, (row) => row.message);
    }

    /**
     * The display of the background calls of the rows: the card of each call takes the state of its row, and each
     * kept part of the call comes after its card. One read of the rows and one read of the parts serve the page.
     */
    async function withBackgroundCalls(stored: readonly StoredMessage[]): Promise<StoredMessage[]> {
        const callIds = new Set<string>();
        for (const row of stored) {
            for (const message of row.displayEnvelope?.messages ?? []) {
                for (const part of message.parts)
                    if (part.type === "data-tool-call" && part.data.backgroundCallId !== undefined) callIds.add(part.data.backgroundCallId);
            }
        }
        if (callIds.size === 0) return [...stored];
        const ids = [...callIds];
        const states = new Map(unwrapOrThrow(await readCalls(pool, ids)).map((call) => [call.callId, call.state]));
        const kept = new Map<string, ConversationUIMessage["parts"]>();
        for (const part of unwrapOrThrow(await keptCallParts(pool, ids))) {
            const checked = checkChatPart(part.frame);
            if (!checked.ok) continue;
            const { source: _source, ...shown } = checked.frame;
            if (!isStoredSourcePart(shown)) continue;
            kept.set(part.callId, [...(kept.get(part.callId) ?? []), conversationDisplayPart(shown)]);
        }
        return stored.map((row) => {
            if (row.displayEnvelope === undefined) return row;
            const messages = row.displayEnvelope.messages.map((message) => ({
                ...message,
                parts: message.parts.flatMap((part) => {
                    if (part.type !== "data-tool-call" || part.data.backgroundCallId === undefined) return [part];
                    const callId = part.data.backgroundCallId;
                    const state = states.get(callId);
                    const card = state === undefined ? part : { ...part, data: { ...part.data, backgroundState: state } };
                    return [card, ...(kept.get(callId) ?? [])];
                }),
            }));
            return { ...row, displayEnvelope: { ...row.displayEnvelope, messages } };
        });
    }

    async function readTurns(threadId: string): Promise<StoredMessage[][]> {
        const { rows } = await pool.query<StoredRow>(
            // ORDER BY must qualify `messages.seq` — a bare `seq` would bind to the
            // `seq::text AS seq` output alias (Postgres resolves an unqualified
            // ORDER BY name to the output column), sorting the bigint as text:
            // "10" before "2". The qualified name forces the bigint column.
            `SELECT ${STORED_ROW_COLUMNS}
         ${storedRowFrom()}
         WHERE messages.thread_id = $1
         ORDER BY messages.seq ASC`,
            [threadId],
        );
        return toTurns(threadId, rows);
    }

    async function readPage(threadId: string, options: LoadPageOptions): Promise<TurnPage> {
        const { rows } = await pool.query<StoredRow & { next_before: string | null }>(PAGE_SQL, [
            threadId,
            options.before === undefined ? null : String(options.before),
            pageLimit(options.limit),
        ]);
        // The cursor rides each row, and an empty page has no row. An empty page has no cursor either:
        // `page_lower` is set only when its row is in the page.
        const next = rows[0]?.next_before ?? null;
        return { turns: await toTurns(threadId, rows), before: next === null ? null : Number(next) };
    }

    function loadAll(threadId: string): ResultAsync<StoredMessage[][], DbError> {
        return tryQuery("thread-history.loadAll", () => readTurns(threadId));
    }

    function loadPage(threadId: string, options: LoadPageOptions): ResultAsync<TurnPage, DbError> {
        return tryQuery("thread-history.loadPage", () => readPage(threadId, options));
    }

    async function readMessage(threadId: string, messageId: string): Promise<ChatMessage | null> {
        const { rows } = await pool.query<StoredRow>(MESSAGE_TURN_SQL, [threadId, messageId, JSON.stringify([{ id: messageId }])]);
        const messages = storedMessagesToChat(await Promise.all(rows.map((row) => toStoredMessage(threadId, row))));
        return messages.find((message) => message.id === messageId) ?? null;
    }

    function loadMessage(threadId: string, messageId: string): ResultAsync<ChatMessage | null, DbError> {
        return tryQuery("thread-history.loadMessage", () => readMessage(threadId, messageId));
    }

    function retractLastTurn(threadId: string): ResultAsync<RetractOutcome, DbError> {
        return withTransaction(pool, "thread-history.retractLastTurn", (client) =>
            // Take the SAME per-thread advisory lock `appendTurn` takes, and take it
            // FIRST — a retract and an append on one thread must never interleave, or
            // the retract could read a boundary mid-append and delete only part of a
            // turn still being written. Serialized on this lock it always sees a whole
            // turn or none of one. Released automatically at COMMIT/ROLLBACK.
            tryQuery("thread-history.retractLastTurn.lock", () => client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [threadId]))
                .andThen(() => waitForMessageIdBackfill(client, "thread-history.retractLastTurn"))
                .andThen(() =>
                    // Locate the tail turn's opening row and, in the same read, learn
                    // whether the thread has any rows at all. The boundary is the greatest
                    // `seq` matching `TURN_START_SQL` — the stored twin of `turnStarts`, so a
                    // `tool`-role continuation, a loop-synthesized nudge, and a later user
                    // message of a turn are all excluded and the cut lands on a real turn
                    // head. The coupling is test-guarded: an append-then-retract round-trip
                    // fails loudly (the just-appended turn reads back as `no-user-turn`
                    // instead of `retracted`) the moment the stored path drifts from what
                    // `turnStarts` reads on the live messages.
                    // `has_rows` separates the two nothing-to-delete cases: an empty thread
                    // (`empty-thread`) from one holding no turn-opening row at all
                    // (`no-user-turn`, anomalous data we refuse rather than empty).
                    // `MAX(seq)` aggregates the bigint column; the `::text` cast is
                    // transport only, so no comparison ever runs against a text projection —
                    // and the boundary rides back as text so a seq beyond 2^53 survives
                    // without float rounding.
                    tryQuery("thread-history.retractLastTurn.boundary", async () => {
                        const { rows } = await client.query<{ has_rows: boolean; boundary: string | null }>(
                            `SELECT EXISTS(SELECT 1 FROM messages WHERE thread_id = $1) AS has_rows,
                    (SELECT MAX(seq)::text FROM messages
                       WHERE thread_id = $1
                         AND ${TURN_START_SQL}) AS boundary`,
                            [threadId],
                        );
                        return presentFirst(rows, "the thread boundary row");
                    }),
                )
                .andThen(({ has_rows, boundary }) => {
                    if (!has_rows) return okAsync<RetractOutcome, DbError>({ kind: "empty-thread" });
                    if (boundary === null) return okAsync<RetractOutcome, DbError>({ kind: "no-user-turn" });
                    // Delete the whole tail turn: every row at or past the boundary seq.
                    // `$2::bigint` compares the bigint column against a bigint, never a
                    // text projection, keeping the comparison exact for large seqs.
                    return tryMutation("thread-history.retractLastTurn.delete", () =>
                        client.query("DELETE FROM messages WHERE thread_id = $1 AND seq >= $2::bigint", [threadId, boundary]),
                    ).andThen((res) =>
                        tryMutation("thread-history.retractLastTurn.deleteTurnRecords", () =>
                            client.query("DELETE FROM cortex_thread_turns WHERE thread_id = $1 AND start_seq >= $2::bigint", [threadId, boundary]),
                        )
                            // A message id never spans two turns, so the records of the tail turn are the records at or past the cut.
                            .andThen(() =>
                                tryMutation("thread-history.retractLastTurn.deleteMessageIds", () =>
                                    client.query("DELETE FROM cortex_message_ids WHERE thread_id = $1 AND seq >= $2::bigint", [threadId, boundary]),
                                ),
                            )
                            .map<RetractOutcome>(() => ({ kind: "retracted", messages: res.rowCount ?? 0 })),
                    );
                }),
        );
    }

    function latestSeq(threadId: string): ResultAsync<number | null, DbError> {
        // `MAX(seq)` over no rows is SQL NULL, so a thread with no messages reads
        // as `null`, not as a seq — the absence a caller reads before it treats
        // the value as an anchor. The `::text` cast carries a seq past 2^53 across
        // the driver intact, the way every other read of this bigint column does,
        // and `Number` makes the crossing in one place.
        return tryQuery("thread-history.latestSeq", () =>
            pool.query<{ max_seq: string | null }>("SELECT MAX(seq)::text AS max_seq FROM messages WHERE thread_id = $1", [threadId]),
        ).map(({ rows }) => {
            const maxSeq = rows[0]?.max_seq ?? null;
            return maxSeq === null ? null : Number(maxSeq);
        });
    }

    function latestTurnAt(threadId: string): ResultAsync<Date | null, DbError> {
        // `MAX(created_at)` over no rows is SQL NULL, so a thread with no messages
        // reads as `null` rather than as a time. This is the thread's ACTIVITY
        // clock — distinct from `cortex_analysis_threads.updated_at`, which a
        // rename also bumps, and so cannot answer "did a turn settle after X".
        return tryQuery("thread-history.latestTurnAt", () =>
            pool.query<{ latest_at: Date | null }>("SELECT MAX(created_at) AS latest_at FROM messages WHERE thread_id = $1", [threadId]),
        ).map(({ rows }) => rows[0]?.latest_at ?? null);
    }

    function countUserTurnsAfter(threadId: string, seq: number): ResultAsync<number, DbError> {
        // `USER_TURN_START_SQL` is the stored twin of `turnStarts` for the turns
        // of a person, and the tail retraction cuts on the same rule. Thus one row
        // matches for each turn that a person opened, and a synthetic nudge of the
        // loop, a record of the host, or a later message of a turn matches none.
        //
        // `$2::bigint` compares the bigint column against a bigint, never against
        // a text projection, thus an anchor past 2^53 still compares exactly.
        // `COUNT(*)` is a bigint as well, and the driver hands a bigint back as
        // text. The explicit cast says so, and `Number` makes the crossing in one
        // place — the way every other read of this column does.
        return tryQuery("thread-history.countUserTurnsAfter", () =>
            pool.query<{ turns: string }>(
                `SELECT COUNT(*)::text AS turns FROM messages
              WHERE thread_id = $1
                AND seq > $2::bigint
                AND ${USER_TURN_START_SQL}`,
                [threadId, seq],
            ),
        ).map(({ rows }) => Number(presentFirst(rows, "the user-turn count row").turns));
    }

    return { appendTurn, writeTurn, loadRecent, loadAll, loadPage, loadMessage, retractLastTurn, latestSeq, latestTurnAt, countUserTurnsAfter };
}
