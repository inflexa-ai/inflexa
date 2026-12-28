/**
 * The durable stream of a chat turn, and of each sub-agent of the turn.
 *
 * The turn writes to the stream of its workflow with the writer of
 * `@dbos-inc/vercel-ai`: each model call writes its text from inside its step,
 * and the harness writes each of its own frames as one `data-harness-frame`
 * chunk. The reader converts the chunks to the `ChatFrame`s that a host gives
 * its client. A model record also holds the input of each tool call, and the
 * converter drops it, thus a client gets the frames of an in-process turn.
 */

import { setTimeout as sleep } from "node:timers/promises";

import { DBOS, Error as DBOSErrors } from "@dbos-inc/dbos-sdk";
import { functionIDGetIncrement, getCurrentContextStore } from "@dbos-inc/dbos-sdk/internal/context";
import { readDurableStream, toolWriter, writeDurableStream, type DurableStreamSource } from "@dbos-inc/vercel-ai";
import type { UIMessageChunk, UIMessageStreamWriter } from "ai";
import { z } from "zod";

import type { ChatFrame, EventSource } from "../contracts/chat-events.js";
import { checkChatPart, isRootFrame, toChatFrame } from "../contracts/chat-frame.js";
import { isKnownPartType, PART_REGISTRY } from "../contracts/part-registry.js";
import { ChatEventSchema } from "../contracts/schemas/chat-events.js";
import { INTERRUPT_MEDIA_TYPE, interruptLengthOf } from "./preempt.js";
import type { EmitFn } from "./types.js";

/** The key of the durable stream of a chat turn. */
export const CHAT_STREAM_KEY = "chat";

/** The data part that names the child workflow of a sub-agent call in the stream of its caller. */
export const SUB_AGENT_STREAM_PART = "data-subagent-stream";

const SubAgentStreamFrameSchema = z.object({ type: z.literal(SUB_AGENT_STREAM_PART), workflowId: z.string() });

/** The data part that ends the merge of a child in the stream of its caller: the call of the child moved to the background. */
export const SUB_AGENT_DETACHED_PART = "data-subagent-detached";

const SubAgentDetachedFrameSchema = z.object({ type: z.literal(SUB_AGENT_DETACHED_PART), workflowId: z.string() });

/** The id of the child workflow that runs a sub-agent call of a workflow. */
export const subAgentWorkflowId = (callerId: string, toolUseId: string): string => `${callerId}-${toolUseId}`;

const HARNESS_FRAME_CHUNK = "data-harness-frame";

/**
 * The chunk that the reader of the library gives a live read when a recovery runs a model step again. It names the
 * attempt whose text the read gave, and that the new attempt replaces.
 */
const SupersededChunkSchema = z.object({ type: z.literal("data-dbos-superseded"), data: z.object({ attempt: z.string().optional() }) });

/** The source of a frame that comes before the first frame of the harness. A turn writes no such frame. */
const UNKNOWN_SOURCE: EventSource = { agentId: "", callPath: [] };

const HarnessFrameChunkSchema = z.object({
    type: z.literal(HARNESS_FRAME_CHUNK),
    data: z.looseObject({ type: z.string() }),
});

/**
 * The chunk that carries one frame of the harness in the stream of a turn. A transient chunk is in the stream, and
 * a reader gets it. A replay of the step does not write it again, and the stored transcript does not hold it.
 */
export function chunkOfFrame(frame: ChatFrame, transient = false): UIMessageChunk {
    return transient ? { type: HARNESS_FRAME_CHUNK, data: frame, transient: true } : { type: HARNESS_FRAME_CHUNK, data: frame };
}

/**
 * Whether a frame from a step shows progress only. Such a frame goes to the stream at once, and a replay of the step
 * does not write it again. Each other frame of a tool step is checkpointed with the step, and the display of a
 * round that a recovery stores keeps it: the end of each call, and each part of the root agent.
 */
function isProgressFrame(frame: ChatFrame): boolean {
    if (!isRootFrame(frame) || frame.type === "tool-started" || frame.type === "iteration") return true;
    return isKnownPartType(frame.type) && PART_REGISTRY[frame.type].transient;
}

/** What the body of a turn workflow writes to its stream, and what each of its tool steps writes. */
export type TurnStreamWriter = {
    /** The emit sink of the loop of the turn. */
    readonly emit: EmitFn;
    /** The writer that the tool steps of the turn give their chunks to, through the library. */
    readonly toolWriter: UIMessageStreamWriter;
    /** Write one frame from the body of the workflow. */
    write(frame: ChatFrame): Promise<void>;
    /**
     * Write one frame from a step as a transient chunk, and wait for the write. The record of the step does not hold the
     * frame, thus a replay of the step does not write it again.
     */
    writeFromStep(frame: ChatFrame): Promise<void>;
    /** Wait for each write in flight. A failed write fails the call. */
    settle(): Promise<void>;
};

/**
 * Run each body write of one workflow after the body write before it ends, and each step write after the step write
 * before it ends.
 *
 * DBOS gives a stream write its offset inside the insert, thus two writes in flight take the same offset, and the
 * write that loses sleeps 100 ms before it tries again. A body write must still take its function id at the call,
 * because a replay finds each checkpoint by the order of the calls. Thus the call reserves its id now, and the
 * chained write takes the reserved id from the context of the workflow when it starts. A step write takes no
 * function id, thus its chain reserves none.
 */
function chainWrites(): (start: () => Promise<void>) => Promise<void> {
    let bodyTail: Promise<void> = Promise.resolve();
    let stepTail: Promise<void> = Promise.resolve();
    const ended = (write: Promise<void>): Promise<void> =>
        write.then(
            () => undefined,
            () => undefined,
        );
    return (start) => {
        if (DBOS.isInStep()) {
            const write = stepTail.then(start, start);
            stepTail = ended(write);
            return write;
        }
        const ctx = getCurrentContextStore();
        if (ctx === undefined || !DBOS.isInWorkflow()) return start();
        const reserved = functionIDGetIncrement();
        const run = (): Promise<void> => {
            // A continuation keeps the async context of its call, thus DBOS reads the id from this same context.
            if (getCurrentContextStore() !== ctx) throw new Error("A chained stream write lost the context of its workflow.");
            const next = ctx.curWFFunctionId;
            ctx.curWFFunctionId = reserved;
            try {
                // DBOS takes the function id before its first await, thus the swap ends before any other call can read it.
                return start();
            } finally {
                ctx.curWFFunctionId = next;
            }
        };
        const write = bodyTail.then(run, run);
        bodyTail = ended(write);
        return write;
    };
}

/**
 * The writer of the stream of a turn workflow. `observe` gets each frame of the turn that goes to the stream: the
 * frames of the body, and the frames of each tool step, the frames that a replay of a step gives again included.
 *
 * From the body a write is checkpointed, thus a replay writes nothing again. From a step a write is at-least-once,
 * and a fold of the frames by the id of a tool call or a part makes a second copy harmless.
 */
export function createTurnStreamWriter(rootSource: EventSource, observe: (frame: ChatFrame) => void): TurnStreamWriter {
    const pending: Promise<void>[] = [];
    const chained = chainWrites();
    const track = (write: Promise<void>): void => {
        // Observed now, thus a failure before the settle is not an unhandled rejection. The settle still sees it.
        write.catch(() => undefined);
        pending.push(write);
    };

    const writer: UIMessageStreamWriter = {
        write(chunk) {
            const frame = harnessFrameOf(chunk);
            if (frame !== undefined) observe(frame);
            track(chained(() => writeDurableStream(CHAT_STREAM_KEY, [chunk])));
        },
        merge(stream) {
            track(
                (async () => {
                    for await (const chunk of stream) writer.write(chunk);
                })(),
            );
        },
        onError: undefined,
    };

    const write = async (frame: ChatFrame): Promise<void> => {
        observe(frame);
        await chained(() => writeDurableStream(CHAT_STREAM_KEY, [chunkOfFrame(frame)]));
    };

    const emit: EmitFn = async (event) => {
        const frame = toChatFrame(event, rootSource);
        if (frame === null) return;
        if (DBOS.isInStep()) {
            const liveOnly = "transient" in event && event.transient === true;
            const transient = liveOnly || isProgressFrame(frame);
            // A model step has no library writer, and a transient chunk is not checkpointed with its step. Thus the
            // chunk goes straight to the stream. The library checkpoints each other frame with its tool step.
            if (transient) writer.write(chunkOfFrame(frame, true));
            else toolWriter().write(chunkOfFrame(frame));
            return;
        }
        await write(frame);
    };

    const writeFromStep = async (frame: ChatFrame): Promise<void> => {
        observe(frame);
        await chained(() => writeDurableStream(CHAT_STREAM_KEY, [chunkOfFrame(frame, true)]));
    };

    return {
        emit,
        toolWriter: writer,
        write,
        writeFromStep,
        async settle() {
            while (pending.length > 0) await Promise.all(pending.splice(0));
        },
    };
}

/** The frame that one harness chunk carries, checked as a frame from outside the process. */
function harnessFrameOf(chunk: unknown): ChatFrame | undefined {
    const carried = HarnessFrameChunkSchema.safeParse(chunk);
    if (!carried.success) return undefined;
    if (carried.data.data.type.startsWith("data-")) {
        const part = checkChatPart(carried.data.data);
        return part.ok ? part.frame : undefined;
    }
    const event = ChatEventSchema.safeParse(carried.data.data);
    return event.success ? event.data : undefined;
}

/**
 * The frames of one chunk of the stream. The text of a model call is the text of the root agent, because a
 * sub-agent writes to the stream of its own workflow. The end chunks of the library carry no fact of the turn,
 * except the error and the abort of a workflow that ended before the turn wrote its own end.
 */
export function framesOfChunk(chunk: UIMessageChunk, rootSource: EventSource): ChatFrame[] {
    switch (chunk.type) {
        case "file": {
            const removed = interruptLengthOfChunk(chunk);
            return removed === undefined ? [] : [{ type: "text-superseded", length: removed, source: rootSource }];
        }
        case "text-delta":
            return chunk.delta.length === 0 ? [] : [{ type: "text-delta", text: chunk.delta, source: rootSource }];
        case "error":
            return [{ type: "error", message: chunk.errorText, source: rootSource }];
        case "abort":
            return [{ type: "finish", source: rootSource, finishReason: "aborted" }];
        default: {
            const frame = harnessFrameOf(chunk);
            return frame === undefined ? [] : [frame];
        }
    }
}

/** What a read needs from DBOS: the `DBOS` class in a launched process, or a `DBOSClient` anywhere else. */
export type ChatStreamSource = {
    readStream<T>(workflowID: string, key: string, options?: { offset?: number; timeoutSeconds?: number }): AsyncGenerator<T, void, unknown>;
    readStreamOffset<T>(workflowID: string, key: string, offset: number, options?: { timeoutSeconds?: number }): Promise<T>;
    retrieveWorkflow(workflowID: string): {
        getStatus(): Promise<{ status: string; error?: unknown; createdAt?: number; input?: unknown } | null>;
    };
};

export type ReadChatTurnOptions = {
    /**
     * The source of the root agent of the turn, which the text of each model call takes. Absent: the source of the
     * first frame of the harness, which the turn writes before its first model call.
     */
    readonly rootSource?: EventSource;
    /** A `DBOSClient` for a process that did not launch DBOS. Absent: the `DBOS` of this process. */
    readonly client?: ChatStreamSource;
};

/**
 * How long a live read of the stream waits for a value before it asks again. DBOS looks at the deadline of a wait
 * only after a query, thus a read in progress ends one poll after its window, and the window stays below the 5 seconds
 * that a stopped read can take.
 */
const READ_WINDOW_SECONDS = 4;

/**
 * A source whose live reads a signal can stop. A live read waits one window for each value and then asks again from
 * the next offset, until the signal aborts. After the abort no read of the stream starts, and the read in progress
 * ends within one window.
 */
export function stoppableSource(inner: ChatStreamSource, signal: AbortSignal): DurableStreamSource {
    async function* readStream<T>(workflowID: string, key: string, options?: { offset?: number }): AsyncGenerator<T, void, unknown> {
        let offset = options?.offset ?? 0;
        while (!signal.aborted) {
            try {
                for await (const value of inner.readStream<T>(workflowID, key, { offset, timeoutSeconds: READ_WINDOW_SECONDS })) {
                    offset += 1;
                    yield value;
                }
                return;
            } catch (error) {
                if (!DBOSErrors.isStreamTimeoutError(error)) throw error;
            }
        }
    }
    return {
        readStream,
        readStreamOffset: (workflowID, key, offset, options) => inner.readStreamOffset(workflowID, key, offset, options),
        retrieveWorkflow: (workflowID) => inner.retrieveWorkflow(workflowID),
    };
}

/** The attempt of a text chunk of the library, whose id is `${attempt}:${part id}`. An attempt id holds no colon. */
function attemptOfTextChunk(id: string): string {
    const end = id.indexOf(":");
    return end === -1 ? id : id.slice(0, end);
}

type ChunkReader = AsyncIterator<UIMessageChunk>;
type StreamRead = { readonly reader: ChunkReader; readonly next: IteratorResult<UIMessageChunk> };

/** How long a read waits for a child workflow that its caller named, and the interval of each look. */
const CHILD_START_WAIT_MS = 10_000;
const CHILD_START_POLL_MS = 50;

/**
 * The chunks of the stream of a sub-agent child. The caller names the child in the same tick as it starts the child,
 * thus the name can arrive before the child exists, and a read of a stream of no workflow fails. A child that never
 * starts fails the tool call of its caller, and the result of that call tells it.
 */
async function* childChunks(workflowID: string, source: DurableStreamSource, signal: AbortSignal): AsyncGenerator<UIMessageChunk> {
    const deadline = Date.now() + CHILD_START_WAIT_MS;
    while ((await source.retrieveWorkflow(workflowID).getStatus()) === null) {
        if (signal.aborted || Date.now() > deadline) return;
        await sleep(CHILD_START_POLL_MS);
    }
    if (signal.aborted) return;
    yield* readDurableStream({ workflowID, key: CHAT_STREAM_KEY, client: source, sendReasoning: false });
}

/** The chunk that the library reader gives after each record of the stream: the offset of the next record. */
const OffsetChunkSchema = z.object({ type: z.literal("data-dbos-offset"), data: z.object({ offset: z.number() }) });

/** A frame of a turn with the offset of the record of the turn stream that holds it. A read from that offset gives the frame again. */
export type TurnFrame = ChatFrame & { readonly offset: number };

/**
 * One event of the read of a turn stream: a frame, or the offset of the next record after the end of a record.
 *
 * A frame of the root carries the offset of its record and its index in that record, and `shownChars`: the length of
 * the text of the current model attempt that the read gave up to this frame. A frame of a sub-agent child has no
 * index, because it has no place in a record of the root.
 */
export type TurnStreamEvent =
    | { readonly kind: "frame"; readonly frame: ChatFrame; readonly offset: number; readonly index?: number; readonly shownChars: number }
    | { readonly kind: "offset"; readonly next: number };

/** Where a read of a turn stream starts: a record offset, and the frames of that record that the reader got already. */
export type TurnStreamStart = {
    readonly offset?: number;
    /** The read skips the frames of the record at `offset` up to and including this index. Absent: it skips none. */
    readonly afterIndex?: number;
    /** The length of the text of the current model attempt that the reader got before. Absent: none. */
    readonly shownChars?: number;
};

// The attempt of a model record is the text id of its execution. Each other record holds a number or nothing there.
const RecordHeadSchema = z.looseObject({
    kind: z.string(),
    attempt: z.union([z.string(), z.number()]).optional(),
    chunks: z.array(z.looseObject({ type: z.string() })).optional(),
});
const attemptOfRecord = (head: z.infer<typeof RecordHeadSchema>): string | undefined => (typeof head.attempt === "string" ? head.attempt : undefined);

/** What a read from an offset takes from the records of the turn before the offset. */
type EarlierRecords = {
    readonly rootSource?: EventSource;
    /** Each child whose call was open at the offset: a record named it, and no later record detached it or ended its call. */
    readonly openChildren: readonly string[];
    /** The attempt of the last model record. */
    readonly lastAttempt?: string;
};

/**
 * Read the records of a turn before an offset. The cost grows with the records of one turn, and only a read from an
 * offset pays it.
 */
async function earlierRecords(turnId: string, end: number, client: ChatStreamSource): Promise<EarlierRecords> {
    let rootSource: EventSource | undefined;
    const children = new Set<string>();
    let lastAttempt: string | undefined;
    for (let offset = 0; offset < end; offset++) {
        const head = RecordHeadSchema.safeParse(await client.readStreamOffset(turnId, CHAT_STREAM_KEY, offset, { timeoutSeconds: 0 }));
        if (!head.success) continue;
        if (head.data.kind === "model" || head.data.kind === "model-end") lastAttempt = attemptOfRecord(head.data) ?? lastAttempt;
        for (const chunk of head.data.chunks ?? []) {
            const frame = harnessFrameOf(chunk);
            rootSource ??= frame?.source;
            const child = SubAgentStreamFrameSchema.safeParse(frame);
            if (child.success) children.add(child.data.workflowId);
            const detached = SubAgentDetachedFrameSchema.safeParse(frame);
            if (detached.success) children.delete(detached.data.workflowId);
            if (frame?.type === "tool-finished" && isRootFrame(frame)) children.delete(subAgentWorkflowId(turnId, frame.toolUseId));
        }
    }
    return { rootSource, openChildren: [...children], lastAttempt };
}

/** Whether a chunk is content of its record that can give a frame. Only such a chunk takes an index in the record. */
function isContentChunk(chunk: UIMessageChunk): boolean {
    return (
        chunk.type === "text-delta" ||
        chunk.type === "error" ||
        chunk.type === "abort" ||
        interruptLengthOfChunk(chunk) !== undefined ||
        HarnessFrameChunkSchema.safeParse(chunk).success
    );
}

/** The length of text that the interrupt marker of a file chunk removes, or `undefined` for each other chunk. */
function interruptLengthOfChunk(chunk: UIMessageChunk): number | undefined {
    if (chunk.type !== "file" || chunk.mediaType !== INTERRUPT_MEDIA_TYPE) return undefined;
    const data = chunk.url.slice(chunk.url.indexOf(",") + 1);
    return interruptLengthOf(chunk.mediaType, Buffer.from(data, "base64").toString("utf8"));
}

/**
 * Read the frames of a turn from its start, live, until the turn ends. A second read gives the same frames. Each
 * frame carries the offset of its record, and a read from an offset gives no frame of an earlier record.
 */
export async function* readChatTurn(turnId: string, options: ReadChatTurnOptions & { readonly offset?: number }): AsyncGenerator<TurnFrame> {
    for await (const event of readTurnStream(turnId, options)) {
        if (event.kind === "frame") yield { ...event.frame, offset: event.offset };
    }
}

/**
 * Read the events of a turn stream from an offset, live, until the turn ends.
 *
 * The read merges the stream of each sub-agent child that the turn names, in the order of arrival. A child stream
 * gives only the frames of the harness: the child ends before its caller continues, and the result of its tool call
 * tells its outcome. A read from an offset merges each child whose call was open at the offset, from the start of the
 * child, also when the child ended since then. A part of a child is folded by its id, thus a repeat does no harm. The
 * end frame of the turn comes last.
 *
 * A read from an offset gets no text of an earlier record, thus `shownChars` gives the length of the text that the
 * client holds of the current attempt. A model step that a recovery runs again then gives a `text-superseded` frame of
 * that length.
 */
export async function* readTurnStream(turnId: string, options: ReadChatTurnOptions & TurnStreamStart): AsyncGenerator<TurnStreamEvent> {
    const stop = new AbortController();
    const client = options.client ?? DBOS;
    const source = stoppableSource(client, stop.signal);
    const start = options.offset ?? 0;
    const readers: ChunkReader[] = [];
    const reads = new Map<ChunkReader, Promise<StreamRead>>();
    const pull = (reader: ChunkReader): void => {
        reads.set(
            reader,
            reader.next().then((next) => ({ reader, next })),
        );
    };
    const open = (chunks: AsyncIterable<UIMessageChunk>): ChunkReader => {
        const reader = chunks[Symbol.asyncIterator]();
        readers.push(reader);
        pull(reader);
        return reader;
    };
    // The length of the text that the read gave for each attempt of a model step, in UTF-16 code units.
    const shownText = new Map<string, number>();
    // The attempt of the last text that the read gave. A new model step ends it, because only the open step runs again.
    let currentAttempt: string | undefined;
    const shownChars = (): number => (currentAttempt === undefined ? 0 : (shownText.get(currentAttempt) ?? 0));
    const children = new Map<string, ChunkReader>();
    const openChild = (workflowId: string): void => {
        children.set(workflowId, open(childChunks(workflowId, source, stop.signal)));
    };

    let rootSource = options.rootSource;
    // A record of the attempt of the shown text that the read skips is stale: a recovery ran its step again.
    let staleCandidate: string | undefined;
    const shown = options.shownChars ?? 0;
    if (start > 0 || shown > 0) {
        const earlier = await earlierRecords(turnId, start, client);
        // The body of a turn writes its first message-start before any step runs, thus the first record names the root.
        rootSource ??= earlier.rootSource;
        if (rootSource === undefined && start > 0) throw new Error("The records of the turn before the offset hold no frame of the harness.");
        for (const child of earlier.openChildren) {
            // A start that failed leaves a named child with no workflow, and the read of such a child waits for its start.
            if ((await client.retrieveWorkflow(child).getStatus()) !== null) openChild(child);
        }
        const atStart = RecordHeadSchema.safeParse(await client.readStreamOffset(turnId, CHAT_STREAM_KEY, start, { timeoutSeconds: 0 }).catch(() => null));
        const startAttempt = atStart.success && atStart.data.kind === "model" && (options.afterIndex ?? -1) >= 0 ? attemptOfRecord(atStart.data) : undefined;
        currentAttempt = startAttempt ?? earlier.lastAttempt;
        if (shown > 0 && currentAttempt !== undefined) shownText.set(currentAttempt, shown);
        staleCandidate = shown > 0 ? startAttempt : undefined;
    }
    const root = open(readDurableStream({ workflowID: turnId, key: CHAT_STREAM_KEY, client: source, sendReasoning: false, offset: start }));
    // The offset of the record of the root stream that the read is in, and the index of the next content chunk of it.
    let recordOffset = start;
    let chunkIndex = 0;
    const skipThrough = options.afterIndex ?? -1;
    const ends: TurnStreamEvent[] = [];
    const supersede = (attempt: string | undefined): TurnStreamEvent | undefined => {
        const length = attempt === undefined ? 0 : (shownText.get(attempt) ?? 0);
        if (attempt !== undefined) shownText.delete(attempt);
        if (length === 0) return undefined;
        return {
            kind: "frame",
            frame: { type: "text-superseded", length, source: rootSource ?? UNKNOWN_SOURCE },
            offset: recordOffset,
            index: chunkIndex - 1,
            shownChars: shownChars(),
        };
    };
    try {
        while (reads.size > 0) {
            const { reader, next } = await Promise.race(reads.values());
            if (next.done === true) {
                reads.delete(reader);
                continue;
            }
            pull(reader);
            const chunk = next.value;
            const frame = harnessFrameOf(chunk);
            if (reader !== root) {
                if (frame !== undefined) yield { kind: "frame", frame, offset: recordOffset, shownChars: shownChars() };
                continue;
            }
            const offsetChunk = OffsetChunkSchema.safeParse(chunk);
            if (offsetChunk.success) {
                // The library skips each record of a stale attempt whole.
                if (staleCandidate !== undefined && recordOffset === start && chunkIndex === 0) {
                    const event = supersede(staleCandidate);
                    if (event !== undefined) yield event;
                }
                staleCandidate = undefined;
                recordOffset = offsetChunk.data.data.offset;
                chunkIndex = 0;
                yield { kind: "offset", next: recordOffset };
                continue;
            }
            if (chunk.type === "start-step") currentAttempt = undefined;
            const superseded = SupersededChunkSchema.safeParse(chunk);
            if (superseded.success) {
                const event = supersede(superseded.data.data.attempt);
                if (event !== undefined) yield event;
                continue;
            }
            if (!isContentChunk(chunk)) continue;
            const index = chunkIndex;
            chunkIndex += 1;
            const child = SubAgentStreamFrameSchema.safeParse(frame);
            if (child.success) {
                if (!children.has(child.data.workflowId)) openChild(child.data.workflowId);
                continue;
            }
            const detached = SubAgentDetachedFrameSchema.safeParse(frame);
            if (detached.success) {
                // A promoted child continues after its turn, thus the read of the turn does not wait for its stream.
                const childReader = children.get(detached.data.workflowId);
                if (childReader !== undefined) {
                    reads.delete(childReader);
                    void Promise.resolve(childReader.return?.()).catch(() => undefined);
                }
                continue;
            }
            if (recordOffset === start && index <= skipThrough) continue;
            rootSource ??= frame?.source;
            if (chunk.type === "text-delta") {
                const attempt = attemptOfTextChunk(chunk.id);
                currentAttempt = attempt;
                shownText.set(attempt, (shownText.get(attempt) ?? 0) + chunk.delta.length);
            }
            const removed = interruptLengthOfChunk(chunk);
            if (removed !== undefined && currentAttempt !== undefined) shownText.set(currentAttempt, Math.max(0, shownChars() - removed));
            for (const rootFrame of framesOfChunk(chunk, rootSource ?? UNKNOWN_SOURCE)) {
                const event: TurnStreamEvent = { kind: "frame", frame: rootFrame, offset: recordOffset, index, shownChars: shownChars() };
                if (rootFrame.type === "finish" || rootFrame.type === "error") ends.push(event);
                else yield event;
            }
        }
        yield* ends;
    } finally {
        // A reader that waits for its next value closes only after that value, thus the close is not awaited. The stop
        // ends each read of the stream within one window, and the readers then close in the background.
        stop.abort();
        for (const read of reads.values()) void read.catch(() => undefined);
        for (const reader of readers) void Promise.resolve(reader.return?.()).catch(() => undefined);
    }
}
