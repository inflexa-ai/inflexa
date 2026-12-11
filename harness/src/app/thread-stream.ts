/**
 * The stream of a thread: the turns of the thread with their frames, the delivery state of each inbox item, and the
 * state of each background call, in one read that stays open across turns. A host continues it from a cursor.
 *
 * The turns come from two sources. The turn records give the turns in their order, keyed by the turn id. A turn opens
 * its record only at its first write, thus the claim of the thread gives the turn in flight before its record. A
 * claimed turn with no record is the latest turn. The frames of a turn come from its durable stream, from the record
 * offset of the cursor.
 *
 * The reader waits on the signal of the thread, which each change sends at its commit, with a fallback read on a
 * timer. A change of an item while the reader follows a turn waits for the frames that the turn stored before it,
 * thus an item that a turn takes at a step boundary comes after the frames of the request before the boundary.
 */

import { setTimeout as sleep } from "node:timers/promises";

import { DBOS, Error as DBOSErrors } from "@dbos-inc/dbos-sdk";
import type { ResultAsync } from "neverthrow";
import { z } from "zod";

import type { ChatFrame } from "../contracts/chat-events.js";
import { CLAIM_START_GRACE_SECONDS } from "../inbox/claim.js";
import { ITEM_COLUMNS, itemOf } from "../inbox/items.js";
import type { ItemDisplay, KindRegistry } from "../inbox/kinds.js";
import { readAttention, type Attention } from "./attention.js";
import { callPartsOfThreadAfter } from "../background/call-parts.js";
import { backgroundChangesAfter, backgroundOf, type BackgroundItem } from "../background/descriptor.js";
import { signalTargetOfThread } from "../inbox/thread-events.js";
import type { SignalListener } from "../inbox/signals.js";
import { tryQuery, type Connectable, type DbError } from "../lib/db-result.js";
import { safeParseJsonAs } from "../lib/parse-json.js";
import { unwrapOrThrow } from "../lib/result.js";
import { CHAT_STREAM_KEY, readTurnStream, type ChatStreamSource, type TurnStreamEvent } from "../loop/chat-stream.js";
import type { TurnOrigin } from "../memory/ai-sdk-message-storage.js";
import { createThreadStore } from "../memory/thread-store.js";
import type { Querier } from "../state/db.js";

/**
 * Where a client is in the stream of a thread. `turnId` is the last turn that the client started, or `null` before the
 * first turn. `frameOffset` is a record offset of the stream of that turn, or `-1` after its `turn-ended`. `frameIndex`
 * is the index of the last frame that the client got in that record, or `-1` for none. `shownChars` is the length of
 * the text of the current model attempt that the client got. `itemSeq`, `callSeq`, and `partSeq` are the last values of
 * the event sequence of the items, the calls, and the parts of the calls that the client got.
 */
export type ThreadCursor = {
    readonly turnId: string | null;
    readonly frameOffset: number;
    readonly frameIndex: number;
    readonly shownChars: number;
    readonly itemSeq: number;
    readonly callSeq: number;
    /** The last value of the event sequence of the parts of the promoted calls that the client got. */
    readonly partSeq: number;
};

export type ItemDelivery = "queued" | "taken" | "withdrawn" | "returned";

export type TurnOutcome = "done" | "aborted" | "failed";

/** One event of the stream of a thread, with the cursor after it. */
export type ThreadEvent = (
    | { readonly type: "turn-started"; readonly turnId: string; readonly origin: TurnOrigin; readonly openedAt: string }
    | { readonly type: "frame"; readonly turnId: string; readonly frame: ChatFrame }
    | { readonly type: "turn-ended"; readonly turnId: string; readonly outcome: TurnOutcome }
    | {
          readonly type: "item";
          readonly itemId: string;
          readonly kind: string;
          /** Who wrote the item, for example `user`, `call:<callId>`, `run:<runId>`, or `instance:<threadId>`. */
          readonly source: string;
          /** How the display shows the item: the title and the detail of its kind. */
          readonly display: ItemDisplay;
          readonly state: ItemDelivery;
          /** The turn and the step boundary that took the item. Present for the state `taken`. */
          readonly turnId?: string;
          readonly step?: string;
      }
    | { readonly type: "background-item"; readonly item: BackgroundItem }
    /** A part that a promoted call emitted after its promote. */
    | { readonly type: "call-part"; readonly callId: string; readonly part: ChatFrame }
    /** The attention of the thread changed. `null`: the thread waits for nobody now. */
    | { readonly type: "attention"; readonly attention: Attention | null }
) & { readonly cursor: ThreadCursor };

export type ReadThreadOptions = {
    /**
     * The cursor of the last event that the client got. Absent: the read starts at the turn in flight or at the next turn.
     * A cursor whose turn is not of the thread starts before the first turn, and it keeps its item, call, and part sequences.
     */
    readonly after?: ThreadCursor;
    readonly signal: AbortSignal;
};

const ThreadCursorSchema = z.object({
    // Postgres takes no NUL in a text parameter, thus a read with such an id fails.
    turnId: z
        .string()
        .refine((id) => !id.includes("\0"))
        .nullable(),
    frameOffset: z.number().int().min(-1),
    frameIndex: z.number().int().min(-1),
    shownChars: z.number().int().min(0),
    itemSeq: z.number().int().min(0),
    callSeq: z.number().int().min(0),
    partSeq: z.number().int().min(0),
});

/** The cursor as one opaque text, for the `id` of an SSE event. */
export function encodeThreadCursor(cursor: ThreadCursor): string {
    return Buffer.from(JSON.stringify(cursor)).toString("base64url");
}

/** The cursor of a text that {@link encodeThreadCursor} made. `undefined` for each other text. */
export function decodeThreadCursor(text: string): ThreadCursor | undefined {
    try {
        const parsed = safeParseJsonAs(Buffer.from(text, "base64url").toString("utf8"), ThreadCursorSchema);
        return parsed.success ? parsed.data : undefined;
    } catch {
        // A text that is no JSON is no cursor.
        return undefined;
    }
}

/** The interval of the fallback read of a reader, when no signal comes. */
export const THREAD_FALLBACK_MS = 2_000;
/** The interval of a look for the workflow of a claimed turn, which starts after its claim commits. */
const CLAIM_START_POLL_MS = 20;
/** A claim whose workflow did not start in this time gets the fallback read only: its host failed to start the turn. */
const CLAIM_START_WAIT_MS = CLAIM_START_GRACE_SECONDS * 1_000;
/** The rows of one read of the changes of the items or of the calls. */
const CHANGES_PAGE = 100;

const ACTIVE_STATUSES: ReadonlySet<string> = new Set(["PENDING", "ENQUEUED"]);

/** The wake of the readers of a thread in this process. One subscription of the signal listener serves each reader of the thread. */
export type ThreadWatches = {
    watch(threadId: string): Promise<ThreadWatch>;
};

export type ThreadWatch = {
    /**
     * Resolves at the next signal of the thread after the last `next`, or after `timeoutMs`, or when the signal aborts.
     * Gives the kind of each signal since the last `next`. A timeout gives none.
     */
    next(timeoutMs: number, signal: AbortSignal): Promise<ReadonlySet<string>>;
    /** False when the watch has no subscription of a signal listener, thus only its timer wakes it. */
    readonly listens: boolean;
    close(): void;
};

type Watcher = { kinds: Set<string>; wake?: () => void };

export function createThreadWatches(signals?: () => SignalListener): ThreadWatches {
    const threads = new Map<string, { readonly watchers: Set<Watcher>; readonly unsubscribe: Promise<(() => void) | undefined> }>();
    return {
        async watch(threadId) {
            let entry = threads.get(threadId);
            if (entry === undefined) {
                const watchers = new Set<Watcher>();
                const subscribed = signals?.()
                    .subscribe(signalTargetOfThread(threadId), (received) => {
                        for (const watcher of watchers) {
                            watcher.kinds.add(received.kind);
                            watcher.wake?.();
                        }
                    })
                    // A reader with no subscription still reads on its fallback timer.
                    .catch(() => undefined);
                entry = { watchers, unsubscribe: subscribed ?? Promise.resolve(undefined) };
                threads.set(threadId, entry);
            }
            const { watchers, unsubscribe } = entry;
            // The watcher joins before the wait, thus a close of the last other reader during the wait keeps the entry.
            const watcher: Watcher = { kinds: new Set() };
            watchers.add(watcher);
            const listens = (await unsubscribe) !== undefined;
            const taken = (): ReadonlySet<string> => {
                const kinds = watcher.kinds;
                watcher.kinds = new Set();
                return kinds;
            };
            return {
                listens,
                async next(timeoutMs, signal) {
                    if (watcher.kinds.size > 0 || signal.aborted) return taken();
                    const woken = new AbortController();
                    watcher.wake = () => woken.abort();
                    await sleep(timeoutMs, undefined, { signal: AbortSignal.any([signal, woken.signal]) }).catch(() => undefined);
                    watcher.wake = undefined;
                    return taken();
                },
                close() {
                    watchers.delete(watcher);
                    watcher.wake?.();
                    if (watchers.size > 0 || threads.get(threadId) !== entry) return;
                    threads.delete(threadId);
                    void unsubscribe.then((stop) => stop?.());
                },
            };
        },
    };
}

export type ThreadStreamDeps = {
    readonly pool: Querier & Connectable;
    /** The kinds of the inbox, for the title of a held item. */
    readonly kinds: KindRegistry;
    readonly watches: ThreadWatches;
    /** A `DBOSClient` for a process that did not launch DBOS. Absent: the `DBOS` of this process. */
    readonly client?: ChatStreamSource;
    /** Absent: {@link THREAD_FALLBACK_MS}. */
    readonly fallbackMs?: number;
};

type TurnRecord = { readonly turnId: string; readonly startSeq: number; readonly status: string; readonly origin?: string; readonly openedAt: Date };

const TurnRecordRowSchema = z.object({
    turn_id: z.string(),
    start_seq: z.coerce.number(),
    status: z.string(),
    origin: z.string().nullable(),
    opened_at: z.date(),
});

const RECORD_COLUMNS = "turn_id, start_seq, status, origin, opened_at";

function recordOf(row: unknown): TurnRecord {
    const parsed = TurnRecordRowSchema.parse(row);
    return { turnId: parsed.turn_id, startSeq: parsed.start_seq, status: parsed.status, origin: parsed.origin ?? undefined, openedAt: parsed.opened_at };
}

/** One record of the thread: the record of a turn, the first record after a start, or the latest record. */
function readRecord(
    pool: Querier,
    threadId: string,
    where: { readonly turnId: string } | { readonly after: number } | { readonly before: number } | { readonly openedAfter: Date } | "first" | "latest",
): ResultAsync<TurnRecord | undefined, DbError> {
    return tryQuery("threadStream.record", async () => {
        const base = `SELECT ${RECORD_COLUMNS} FROM cortex_thread_turns WHERE thread_id = $1 AND turn_id IS NOT NULL`;
        const { rows } =
            where === "first"
                ? await pool.query(`${base} ORDER BY start_seq LIMIT 1`, [threadId])
                : where === "latest"
                  ? await pool.query(`${base} ORDER BY start_seq DESC LIMIT 1`, [threadId])
                  : "turnId" in where
                    ? await pool.query(`${base} AND turn_id = $2 ORDER BY start_seq DESC LIMIT 1`, [threadId, where.turnId])
                    : "before" in where
                      ? await pool.query(`${base} AND start_seq < $2 ORDER BY start_seq DESC LIMIT 1`, [threadId, where.before])
                      : "openedAfter" in where
                        ? await pool.query(`${base} AND opened_at > $2 ORDER BY start_seq LIMIT 1`, [threadId, where.openedAfter])
                        : await pool.query(`${base} AND start_seq > $2 ORDER BY start_seq LIMIT 1`, [threadId, where.after]);
        return rows[0] === undefined ? undefined : recordOf(rows[0]);
    });
}

function readClaim(pool: Querier, threadId: string): ResultAsync<string | undefined, DbError> {
    return tryQuery("threadStream.claim", async () => {
        const { rows } = await pool.query<{ active_turn_id: string | null }>("SELECT active_turn_id FROM cortex_analysis_threads WHERE thread_id = $1", [
            threadId,
        ]);
        return rows[0]?.active_turn_id ?? undefined;
    });
}

function readLastSeqs(pool: Querier, threadId: string): ResultAsync<{ readonly itemSeq: number; readonly callSeq: number; readonly partSeq: number }, DbError> {
    return tryQuery("threadStream.lastSeqs", async () => {
        const { rows } = await pool.query<{ item_seq: string | null; call_seq: string | null; part_seq: string | null }>(
            `SELECT (SELECT max(updated_seq) FROM cortex_inbox_items WHERE thread_id = $1)::text AS item_seq,
                    (SELECT max(updated_seq) FROM cortex_background_calls WHERE thread_id = $1)::text AS call_seq,
                    (SELECT max(updated_seq) FROM cortex_call_parts WHERE thread_id = $1)::text AS part_seq`,
            [threadId],
        );
        return { itemSeq: Number(rows[0]?.item_seq ?? 0), callSeq: Number(rows[0]?.call_seq ?? 0), partSeq: Number(rows[0]?.part_seq ?? 0) };
    });
}

const ItemChangeRowSchema = z.object({
    item_id: z.string(),
    kind: z.string(),
    source: z.string(),
    state: z.enum(["new", "taken", "withdrawn"]),
    taken_by_turn: z.string().nullable(),
    taken_at_step: z.string().nullable(),
    returned: z.boolean(),
    updated_seq: z.coerce.number(),
});

type ItemChange = {
    readonly itemId: string;
    readonly kind: string;
    readonly source: string;
    readonly display: ItemDisplay;
    readonly state: ItemDelivery;
    readonly turnId?: string;
    readonly step?: string;
    readonly seq: number;
};

function readItemChanges(pool: Querier, kinds: KindRegistry, threadId: string, afterSeq: number): ResultAsync<ItemChange[], DbError> {
    return tryQuery("threadStream.items", async () => {
        const { rows } = await pool.query(
            `SELECT ${ITEM_COLUMNS}, state, taken_by_turn, taken_at_step, returned_at IS NOT NULL AS returned, updated_seq FROM cortex_inbox_items
              WHERE thread_id = $1 AND updated_seq > $2 ORDER BY updated_seq LIMIT $3`,
            [threadId, afterSeq, CHANGES_PAGE],
        );
        return rows.map((row): ItemChange => {
            const parsed = ItemChangeRowSchema.parse(row);
            const state: ItemDelivery = parsed.state === "new" ? (parsed.returned ? "returned" : "queued") : parsed.state;
            const item = itemOf(row);
            return {
                itemId: parsed.item_id,
                kind: parsed.kind,
                source: parsed.source,
                display: kinds.entryOf(item.kind)?.display(item) ?? { title: item.kind },
                state,
                turnId: parsed.state === "taken" ? (parsed.taken_by_turn ?? undefined) : undefined,
                step: parsed.state === "taken" ? (parsed.taken_at_step ?? undefined) : undefined,
                seq: parsed.updated_seq,
            };
        });
    });
}

const TurnOriginSchema = z.enum(["user", "notification"]);
const TurnInputSchema = z.tuple([z.looseObject({ origin: TurnOriginSchema.optional() })]);

/**
 * The thread and the analysis of a turn, from the input of its workflow: a turn of a chat or a wake turn of a run agent,
 * a step, or a child that runs the turn of an instance. The scope of a child names the thread of its caller.
 */
const TurnOwnerSchema = z.tuple([
    z.union([
        z.looseObject({ turnId: z.string(), threadId: z.string(), analysisId: z.string() }),
        z
            .looseObject({ instance: z.looseObject({ threadId: z.string() }), analysisId: z.string() })
            .transform(({ instance, analysisId }) => ({ threadId: instance.threadId, analysisId })),
        z
            .looseObject({ payload: z.looseObject({ instanceThreadId: z.string() }), scope: z.looseObject({ analysisId: z.string() }) })
            .transform(({ payload, scope }) => ({ threadId: payload.instanceThreadId, analysisId: scope.analysisId })),
    ]),
]);

/** A turn that the reader starts: its record when it has one. */
type TurnRef = { readonly turnId: string; readonly record?: TurnRecord };

/**
 * Read the stream of a thread, live, until the signal aborts. Each event carries the cursor after it, and a read with
 * that cursor gives each later event and no earlier one.
 */
export async function* readThread(deps: ThreadStreamDeps, threadId: string, options: ReadThreadOptions): AsyncGenerator<ThreadEvent> {
    const { pool } = deps;
    const { signal } = options;
    const client = deps.client ?? DBOS;
    const fallbackMs = deps.fallbackMs ?? THREAD_FALLBACK_MS;
    const watch = await deps.watches.watch(threadId);
    let cursor: ThreadCursor;

    const statusOf = (turnId: string): ReturnType<ReturnType<ChatStreamSource["retrieveWorkflow"]>["getStatus"]> => client.retrieveWorkflow(turnId).getStatus();
    /**
     * Whether a turn is of the thread: the thread has its record, or the input of its workflow names the thread. The
     * claim is no proof, because it names a turn and not the workflow. The row of the thread must agree with the input.
     */
    const isOfThread = async (turnId: string): Promise<boolean> => {
        if (unwrapOrThrow(await readRecord(pool, threadId, { turnId })) !== undefined) return true;
        const input = TurnOwnerSchema.safeParse((await statusOf(turnId))?.input);
        if (!input.success || input.data[0].threadId !== threadId) return false;
        const thread = unwrapOrThrow(await createThreadStore(pool).getThread(threadId));
        return thread?.analysisId === input.data[0].analysisId;
    };

    // The claimed turn with no workflow yet, and when the reader saw it first.
    let claimSeen: { readonly turnId: string; readonly at: number } | undefined;

    /** The turn after the turn of the cursor: the next record, else the claimed turn when its workflow exists and it is of the thread. */
    const nextTurn = async (after: string | null): Promise<TurnRef | "starting" | undefined> => {
        const current = after === null ? undefined : unwrapOrThrow(await readRecord(pool, threadId, { turnId: after }));
        // A turn that ended with no record has no place among the records: the records that opened after its start follow it.
        const startOfAfter = after === null || current !== undefined ? undefined : (await statusOf(after))?.createdAt;
        const where = current !== undefined ? { after: current.startSeq } : startOfAfter !== undefined ? { openedAfter: new Date(startOfAfter) } : "first";
        if (after === null || current !== undefined || startOfAfter !== undefined) {
            const next = unwrapOrThrow(await readRecord(pool, threadId, where));
            if (next !== undefined && next.turnId !== after) return { turnId: next.turnId, record: next };
        }
        const claimed = unwrapOrThrow(await readClaim(pool, threadId));
        if (claimed === undefined || claimed === after) return undefined;
        const record = unwrapOrThrow(await readRecord(pool, threadId, { turnId: claimed }));
        // A record of the claimed turn that is not after the turn of the cursor is a claim that outlived its turn.
        if (record !== undefined && current !== undefined && record.startSeq <= current.startSeq) return undefined;
        // The claim commits before the start of its workflow.
        if ((await statusOf(claimed)) === null) {
            const since = claimSeen?.turnId === claimed ? claimSeen.at : Date.now();
            claimSeen = { turnId: claimed, at: since };
            return Date.now() - since < CLAIM_START_WAIT_MS ? "starting" : undefined;
        }
        if (record === undefined && !(await isOfThread(claimed))) return undefined;
        return { turnId: claimed, record };
    };

    // An item that a turn took before the reader started that turn waits for the start of the turn.
    const ahead = { taken: false };
    let deferredSeq: number | undefined;
    // The attention that the reader gave last. `undefined` before the first read: a first read gives only an attention.
    let lastAttention: string | undefined;
    // The attention changes only with a pause, an ask, a turn, or an item. A watch with no listener reads it at each tick.
    let attentionDue = true;
    const noteWake = (kinds: ReadonlySet<string>): void => {
        if (!watch.listens || ["pause", "ask", "turn", "item"].some((kind) => kinds.has(kind))) attentionDue = true;
    };
    const attentionChange = async (): Promise<ThreadEvent | undefined> => {
        const attention = unwrapOrThrow(await readAttention(pool, deps.kinds, threadId));
        const key = JSON.stringify(attention);
        const changed = lastAttention === undefined ? attention !== null : key !== lastAttention;
        lastAttention = key;
        return changed ? { type: "attention", attention, cursor } : undefined;
    };
    const changes = async function* (): AsyncGenerator<ThreadEvent> {
        yield* changesOfRows();
        if (!attentionDue) return;
        attentionDue = false;
        const attention = await attentionChange();
        if (attention !== undefined) yield attention;
    };
    const changesOfRows = async function* (): AsyncGenerator<ThreadEvent> {
        ahead.taken = false;
        for (;;) {
            const items = unwrapOrThrow(await readItemChanges(pool, deps.kinds, threadId, cursor.itemSeq));
            const calls = unwrapOrThrow(await backgroundChangesAfter(pool, threadId, cursor.callSeq, CHANGES_PAGE));
            const parts = unwrapOrThrow(await callPartsOfThreadAfter(pool, threadId, cursor.partSeq, CHANGES_PAGE));
            // A full page can hold rows past the end of another page, thus the merge stops at the end of each full page.
            const pages = [items, calls, parts];
            const cap = Math.min(...pages.map((page) => (page.length === CHANGES_PAGE ? (page.at(-1)?.seq ?? Infinity) : Infinity)));
            const merged = [
                ...items.map((item) => ({ seq: item.seq, item })),
                ...calls.map((call) => ({ seq: call.seq, call })),
                ...parts.map((part) => ({ seq: part.seq, part })),
            ]
                .filter((change) => change.seq <= cap)
                .sort((a, b) => a.seq - b.seq);
            for (const change of merged) {
                if ("item" in change) {
                    const { seq, ...item } = change.item;
                    // A turn that the reader never starts, for example one that ended with no record, gets its take at the second pass.
                    if (item.state === "taken" && item.turnId !== undefined && item.turnId !== cursor.turnId && seq !== deferredSeq) {
                        ahead.taken = true;
                        deferredSeq = seq;
                        return;
                    }
                    cursor = { ...cursor, itemSeq: seq };
                    yield { type: "item", ...item, cursor };
                } else if ("call" in change) {
                    cursor = { ...cursor, callSeq: change.seq };
                    yield { type: "background-item", item: change.call.item, cursor };
                } else {
                    cursor = { ...cursor, partSeq: change.seq };
                    // A stored part that is no frame of this version gives no event, and the next event carries its value.
                    if (change.part.frame !== undefined) yield { type: "call-part", callId: change.part.callId, part: change.part.frame, cursor };
                }
            }
            if (pages.every((page) => page.length < CHANGES_PAGE)) return;
        }
    };

    const turnStarted = async (turn: TurnRef): Promise<ThreadEvent> => {
        const status = await statusOf(turn.turnId);
        const input = TurnInputSchema.safeParse(status?.input);
        const recorded = TurnOriginSchema.safeParse(turn.record?.origin);
        const origin: TurnOrigin = (recorded.success ? recorded.data : undefined) ?? (input.success ? input.data[0].origin : undefined) ?? "user";
        const openedAt = status?.createdAt === undefined ? (turn.record?.openedAt ?? new Date()) : new Date(status.createdAt);
        cursor = { ...cursor, turnId: turn.turnId, frameOffset: 0, frameIndex: -1, shownChars: 0 };
        return { type: "turn-started", turnId: turn.turnId, origin, openedAt: openedAt.toISOString(), cursor };
    };

    /** Follow the turn of the cursor from its position to its end, with the changes of the items and the calls between its frames. */
    const followTurn = async function* (turnId: string): AsyncGenerator<ThreadEvent> {
        let endFrame: ChatFrame | undefined;
        if ((await statusOf(turnId)) !== null) {
            const stream = readTurnStream(turnId, {
                client,
                offset: cursor.frameOffset,
                afterIndex: cursor.frameIndex,
                shownChars: cursor.shownChars,
            })[Symbol.asyncIterator]();
            // The offset of the next record that the read did not finish.
            let consumed = cursor.frameOffset;
            const take = (event: TurnStreamEvent): ThreadEvent | undefined => {
                if (event.kind === "offset") {
                    consumed = event.next;
                    cursor = { ...cursor, frameOffset: event.next, frameIndex: -1 };
                    return undefined;
                }
                if (event.frame.type === "finish" || event.frame.type === "error") endFrame = event.frame;
                // A frame of a child has no place in a record of the root, thus the cursor stays.
                if (event.index !== undefined) cursor = { ...cursor, frameOffset: event.offset, frameIndex: event.index, shownChars: event.shownChars };
                return { type: "frame", turnId, frame: event.frame, cursor };
            };
            const stored = async (offset: number): Promise<boolean> => {
                try {
                    await client.readStreamOffset(turnId, CHAT_STREAM_KEY, offset, { timeoutSeconds: 0 });
                    return true;
                } catch (error) {
                    if (DBOSErrors.isStreamTimeoutError(error)) return false;
                    throw error;
                }
            };
            let pending = stream.next();
            // A take that waited for the start of this turn reads at once, after the frames that the turn stored before it.
            let wake: Promise<ReadonlySet<string>> = ahead.taken ? Promise.resolve(new Set(["item"])) : watch.next(fallbackMs, signal);
            try {
                for (;;) {
                    const won = await Promise.race([
                        pending.then((result) => ({ kind: "frame" as const, result })),
                        wake.then((kinds) => ({ kind: "wake" as const, kinds })),
                    ]);
                    if (signal.aborted) return;
                    if (won.kind === "frame") {
                        if (won.result.done === true) break;
                        pending = stream.next();
                        const event = take(won.result.value);
                        if (event !== undefined) yield event;
                        continue;
                    }
                    noteWake(won.kinds);
                    wake = watch.next(fallbackMs, signal);
                    // The frames that the turn stored before a change come before the change.
                    let ended = false;
                    while (await stored(consumed)) {
                        const result = await pending;
                        if (result.done === true) {
                            ended = true;
                            break;
                        }
                        pending = stream.next();
                        const event = take(result.value);
                        if (event !== undefined) yield event;
                    }
                    yield* changes();
                    if (ended) break;
                }
            } finally {
                pending.catch(() => undefined);
                void stream.return(undefined).catch(() => undefined);
            }
        }
        const record = unwrapOrThrow(await readRecord(pool, threadId, { turnId }));
        const status = await statusOf(turnId);
        cursor = { ...cursor, frameOffset: -1, frameIndex: -1, shownChars: 0 };
        yield { type: "turn-ended", turnId, outcome: outcomeOf(record?.status, endFrame, status?.status), cursor };
    };

    try {
        if (options.after !== undefined) {
            const { after } = options;
            // An error here gives a loop, because a client opens the stream again with the same cursor. A start at the turn in
            // flight loses the turns that ended after the cursor. Thus the read starts before the first turn of the thread.
            cursor =
                after.turnId === null || (await isOfThread(after.turnId)) ? after : { ...after, turnId: null, frameOffset: -1, frameIndex: -1, shownChars: 0 };
        } else {
            const seqs = unwrapOrThrow(await readLastSeqs(pool, threadId));
            const claimed = unwrapOrThrow(await readClaim(pool, threadId));
            const status = claimed === undefined ? null : await statusOf(claimed);
            const inFlight = claimed !== undefined && status !== null && ACTIVE_STATUSES.has(status.status) && (await isOfThread(claimed));
            const latest = inFlight ? undefined : unwrapOrThrow(await readRecord(pool, threadId, "latest"));
            cursor = { turnId: latest?.turnId ?? null, frameOffset: -1, frameIndex: -1, shownChars: 0, ...seqs };
            for (const item of unwrapOrThrow(await backgroundOf(pool, threadId))) {
                if (item.state === "running") yield { type: "background-item", item, cursor };
            }
            if (inFlight) {
                yield await turnStarted({ turnId: claimed, record: unwrapOrThrow(await readRecord(pool, threadId, { turnId: claimed })) });
            }
        }
        while (!signal.aborted) {
            yield* changes();
            if (cursor.turnId !== null && cursor.frameOffset >= 0) {
                yield* followTurn(cursor.turnId);
                continue;
            }
            const next = await nextTurn(cursor.turnId);
            if (next === "starting") {
                noteWake(await watch.next(CLAIM_START_POLL_MS, signal));
                continue;
            }
            if (next !== undefined) {
                yield await turnStarted(next);
                continue;
            }
            if (ahead.taken) continue;
            noteWake(await watch.next(fallbackMs, signal));
        }
    } finally {
        watch.close();
    }
}

/**
 * The cursor after the latest turn record of a thread, with the latest values of the event sequence. A client that
 * reads the page of a thread first, and then opens the stream with this cursor, misses no turn that ended between.
 */
export async function readThreadCursor(pool: Querier, threadId: string, client: ChatStreamSource = DBOS): Promise<ThreadCursor> {
    const seqs = unwrapOrThrow(await readLastSeqs(pool, threadId));
    const claimed = unwrapOrThrow(await readClaim(pool, threadId));
    const status = claimed === undefined ? null : await client.retrieveWorkflow(claimed).getStatus();
    const inFlight = claimed !== undefined && status !== null && ACTIVE_STATUSES.has(status.status) ? claimed : undefined;
    // A turn in flight comes after the cursor, thus a read from the cursor gives the turn from its start.
    const inFlightRecord = inFlight === undefined ? undefined : unwrapOrThrow(await readRecord(pool, threadId, { turnId: inFlight }));
    const before = unwrapOrThrow(await readRecord(pool, threadId, inFlightRecord === undefined ? "latest" : { before: inFlightRecord.startSeq }));
    const turnId = before?.turnId === inFlight ? null : (before?.turnId ?? null);
    return { turnId, frameOffset: -1, frameIndex: -1, shownChars: 0, ...seqs };
}

/**
 * The outcome of a turn: its record when the record closed, else the end frame of its stream, else the status of its
 * workflow. A workflow that failed or that a cancel ended before its first write has no record and no end frame.
 */
function outcomeOf(status: string | undefined, endFrame: ChatFrame | undefined, workflowStatus: string | undefined): TurnOutcome {
    if (status === "done" || status === "aborted" || status === "failed") return status;
    if (endFrame?.type === "error") return "failed";
    if (endFrame?.type === "finish" && endFrame.finishReason === "aborted") return "aborted";
    if (workflowStatus === "ERROR" || workflowStatus === "MAX_RECOVERY_ATTEMPTS_EXCEEDED") return "failed";
    if (workflowStatus === "CANCELLED") return "aborted";
    return "done";
}
