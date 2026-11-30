import type { Result, ResultAsync } from "neverthrow";
import { createSignal } from "solid-js";
import { createStore, produce } from "solid-js/store";

import type { AgentInstance, ThreadStreamEvent, ThreadTurnOutcome } from "../../api/conversation.ts";
import { describeClientError, type ClientError } from "../../client/api.ts";
import { streamThread, streamThreadFromStart } from "../../client/conversation.ts";
import { getLogger } from "../../lib/log.ts";
import { runAfter } from "../../lib/timer.ts";

// The read-only conversation of one agent instance, which the main view shows in place of the chat. The stream of
// the instance thread is its one source: the stored display of an instance turn holds no message, and its sub-agent
// writes no text. Thus the view shows the messages that the instance got, the calls that it made, and its turns.
// One chat screen is mounted at a time, thus a module singleton is correct.

/** One entry of the conversation of an instance. */
export type AgentViewEntry =
    /** A message that the chat agent sent to the instance: a task, or the answer to a question. */
    | { readonly kind: "message"; readonly id: string; readonly title: string; readonly detail?: string }
    | { readonly kind: "turn"; readonly id: string; readonly state: "running" | ThreadTurnOutcome }
    | {
          readonly kind: "call";
          readonly id: string;
          readonly name: string;
          readonly detail?: string;
          readonly status: "running" | "ok" | "error" | "denied";
          readonly durationMs?: number;
      };

/** The entries that the view holds at most. The oldest go first, the same as the mount cap of the chat. */
const ENTRY_CAP = 500;

const [viewed, setViewed] = createSignal<AgentInstance | null>(null);
const [entries, setEntries] = createStore<AgentViewEntry[]>([]);

/** The instance whose conversation the main view shows, or `null` for the chat. Read in a tracking scope. */
export const viewedAgent = viewed;

/** The entries of the conversation that the view shows, oldest first. Read in a tracking scope. */
export function agentViewEntries(): readonly AgentViewEntry[] {
    return entries;
}

/** How the view reaches the server. Tests replace each call. */
export type AgentViewOpts = {
    /** The events of the instance thread from its first event: `GET {T}/stream?from=start`. Real: {@link streamThreadFromStart}. */
    readonly streamFromStart: (
        analysisId: string,
        threadId: string,
        signal: AbortSignal,
    ) => ResultAsync<AsyncGenerator<Result<ThreadStreamEvent, ClientError>>, ClientError>;
    /** The events after a cursor, after a break: `GET {T}/stream` with `Last-Event-ID`. Real: {@link streamThread}. */
    readonly streamAfter: (
        analysisId: string,
        threadId: string,
        after: string,
        signal: AbortSignal,
    ) => ResultAsync<AsyncGenerator<Result<ThreadStreamEvent, ClientError>>, ClientError>;
    /** Wait `ms`, or less when `signal` aborts. */
    readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>;
};

export const DEFAULT_AGENT_VIEW_OPTS: AgentViewOpts = {
    streamFromStart: (analysisId, threadId, signal) => streamThreadFromStart(analysisId, threadId, signal),
    streamAfter: (analysisId, threadId, after, signal) => streamThread(analysisId, threadId, after, signal),
    sleep: (ms, signal) =>
        new Promise((resolve) => {
            if (signal.aborted) {
                resolve();
                return;
            }
            const stop = runAfter(ms, () => resolve(), { unref: true });
            signal.addEventListener(
                "abort",
                () => {
                    stop();
                    resolve();
                },
                { once: true },
            );
        }),
};

/** The wait before the stream opens again after a break. */
const RETRY_MS = 2_000;

let controller: AbortController | null = null;

/**
 * Show the conversation of an instance in the main view, and read the stream of its thread until
 * {@link closeAgentView}. A break opens the stream again after the last event, thus no event comes two times.
 */
export async function openAgentView(analysisId: string, agent: AgentInstance, opts: AgentViewOpts = DEFAULT_AGENT_VIEW_OPTS): Promise<void> {
    closeAgentView();
    const mine = new AbortController();
    controller = mine;
    setViewed(agent);
    const { signal } = mine;
    // A function and not an inline test: a close changes the signal during each await below.
    const stopped = (): boolean => signal.aborted;
    let cursor: string | null = null;
    while (!stopped()) {
        const after: string | null = cursor;
        const opened: Result<AsyncGenerator<Result<ThreadStreamEvent, ClientError>>, ClientError> = after === null
            ? await opts.streamFromStart(analysisId, agent.threadId, signal)
            : await opts.streamAfter(analysisId, agent.threadId, after, signal);
        if (opened.isOk()) {
            for await (const event of opened.value) {
                if (stopped()) return;
                if (event.isErr()) continue;
                applyAgentEvent(event.value);
                cursor = event.value.cursor;
            }
        } else if (opened.error.type !== "aborted") {
            getLogger("chat").debug({ threadId: agent.threadId, err: describeClientError(opened.error) }, "the stream of the agent could not open");
        }
        if (stopped()) return;
        await opts.sleep(RETRY_MS, signal);
    }
}

/** Return the main view to the chat, and stop the stream of the instance. */
export function closeAgentView(): void {
    controller?.abort();
    controller = null;
    setViewed(null);
    setEntries([]);
}

/** Add an entry, or change the entry with the same kind and id in its place. */
function upsert(entry: AgentViewEntry): void {
    setEntries(
        produce((list) => {
            const index = list.findIndex((candidate) => candidate.kind === entry.kind && candidate.id === entry.id);
            if (index !== -1) {
                list[index] = entry;
                return;
            }
            list.push(entry);
            while (list.length > ENTRY_CAP) list.shift();
        }),
    );
}

/** The entry of a call with the id, when the view holds it. */
function callOf(id: string): Extract<AgentViewEntry, { kind: "call" }> | undefined {
    const found = entries.find((entry) => entry.kind === "call" && entry.id === id);
    return found?.kind === "call" ? found : undefined;
}

/**
 * Apply one event of the instance stream. Each frame of an instance has the source of a sub-agent, thus the view
 * reads each call at each depth. A frame of a different type has no entry: the sub-agent writes no text.
 */
export function applyAgentEvent(event: ThreadStreamEvent): void {
    switch (event.type) {
        case "item":
            upsert({ kind: "message", id: event.itemId, title: event.display.title, detail: event.display.detail });
            return;
        case "turn-started":
            upsert({ kind: "turn", id: event.turnId, state: "running" });
            return;
        case "turn-ended":
            upsert({ kind: "turn", id: event.turnId, state: event.outcome });
            return;
        case "frame": {
            const frame = event.frame;
            if (frame.type === "tool-started") {
                upsert({ kind: "call", id: frame.toolUseId, name: frame.name, detail: frame.detail, status: "running" });
            } else if (frame.type === "tool-finished") {
                // A call that moved to the background has no end of its own in this stream.
                const status = frame.outcome === "backgrounded" ? "running" : frame.outcome;
                upsert({
                    kind: "call",
                    id: frame.toolUseId,
                    name: frame.name,
                    detail: frame.detail ?? callOf(frame.toolUseId)?.detail,
                    status,
                    durationMs: frame.durationMs,
                });
            }
            return;
        }
        case "background-item":
        case "call-part":
        case "attention":
            return;
        default: {
            const _exhaustive: never = event;
            throw new Error(`unhandled thread event: ${JSON.stringify(_exhaustive)}`);
        }
    }
}
