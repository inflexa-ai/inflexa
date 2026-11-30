import { createSignal } from "solid-js";
import type { ResultAsync } from "neverthrow";
import type { ToolCallPart } from "@inflexa-ai/harness/contracts/index.js";

import type { StoppedWork, WorkList } from "../../api/paused_work.ts";
import { describeClientError, type ClientError } from "../../client/api.ts";
import { fetchWork, stopWork } from "../../client/paused_work.ts";
import { notify } from "./notice.ts";

// The background calls of the open thread: each tool call that a message moved out of its turn. The activity panel
// shows each one that runs as a subject with its own stop, and a tool block reads the state of its call. One chat
// screen is mounted at a time, thus a module singleton is correct.

/** One background call of the open thread. */
export type BackgroundItem = {
    /** The id of the call, which is the id of its work. */
    readonly id: string;
    readonly state: NonNullable<ToolCallPart["backgroundState"]>;
    /** The name of the tool that the call runs. */
    readonly title: string;
    /** ISO 8601. */
    readonly startedAt: string;
    /** The turn that moved the call to the background. */
    readonly turnId: string;
};

const [items, setItems] = createSignal<readonly BackgroundItem[]>([]);

/** The background calls of the open thread, newest first. Read in a tracking scope. */
export const backgroundItems = items;

/** The reads and the stop of the background calls. Tests replace each one. */
export type BackgroundOpts = {
    /** The active work of the analysis. Real: `GET {A}/work`. */
    readonly listWork: (analysisId: string) => ResultAsync<WorkList, ClientError>;
    /** Stop one work. Real: `POST {A}/work/:workId/stop`. */
    readonly stopWork: (analysisId: string, workId: string) => ResultAsync<StoppedWork, ClientError>;
};

const DEFAULT_BACKGROUND_OPTS: BackgroundOpts = {
    listWork: (analysisId) => fetchWork(analysisId),
    stopWork: (analysisId, workId) => stopWork(analysisId, workId),
};

// The newest read wins, thus a read for a thread that the user left cannot write over the open one.
let readGeneration = 0;

/**
 * Read the background calls of the thread from the active work of the analysis. A failed read keeps the items of the
 * last read, because an empty list would say that each call ended.
 */
export async function refreshBackground(analysisId: string, threadId: string | null, opts: BackgroundOpts = DEFAULT_BACKGROUND_OPTS): Promise<void> {
    const mine = ++readGeneration;
    if (threadId === null) {
        setItems([]);
        return;
    }
    const listed = await opts.listWork(analysisId);
    if (mine !== readGeneration || listed.isErr()) return;
    const calls: BackgroundItem[] = [];
    for (const work of listed.value.work) {
        if (work.kind !== "call" || work.threadId !== threadId || work.call === undefined) continue;
        calls.push({ id: work.workId, state: "running", title: work.call.tool, startedAt: work.call.startedAt, turnId: work.call.turnId });
    }
    calls.sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));
    setItems(calls);
}

/** Stop one background call. The turn of the call runs on. A failed stop raises a notice, and the call stays in the list. */
export async function stopBackgroundItem(analysisId: string, item: BackgroundItem, opts: BackgroundOpts = DEFAULT_BACKGROUND_OPTS): Promise<void> {
    const stopped = await opts.stopWork(analysisId, item.id);
    stopped.match(
        () => setItems((current) => current.map((candidate) => (candidate.id === item.id ? { ...candidate, state: "canceled" } : candidate))),
        (e) => notify({ kind: "error", text: `Could not stop ${item.title}: ${describeClientError(e)}` }),
    );
}

/** Forget the calls of the thread, for a swap of the open thread. */
export function clearBackground(): void {
    readGeneration += 1;
    setItems([]);
}
