import { createSignal } from "solid-js";
import type { ResultAsync } from "neverthrow";

import type { BackgroundItem } from "../../api/conversation.ts";
import type { StoppedWork } from "../../api/paused_work.ts";
import { describeClientError, type ClientError } from "../../client/api.ts";
import { stopWork } from "../../client/paused_work.ts";
import { notify } from "./notice.ts";

// The background calls of the open thread: each tool call that a message moved out of its turn. The stream of the
// thread writes them: the list at the open, then each change. The activity panel shows each one that runs as a
// subject with its own stop. One chat screen is mounted at a time, thus a module singleton is correct.

const [items, setItems] = createSignal<readonly BackgroundItem[]>([]);

/** The background calls of the open thread, newest start first. Read in a tracking scope. */
export const backgroundItems = items;

/** Replace the background calls with the list of the thread. */
export function setBackgroundItems(list: readonly BackgroundItem[]): void {
    setItems([...list]);
}

/** Write one changed background call: a new call goes first, and a known call changes in its place. */
export function upsertBackgroundItem(item: BackgroundItem): void {
    setItems((current) => {
        const index = current.findIndex((candidate) => candidate.id === item.id);
        if (index === -1) return [item, ...current];
        return current.map((candidate, i) => (i === index ? item : candidate));
    });
}

/** The stop of a background call. Tests replace it. */
export type BackgroundOpts = {
    /** Stop one work. Real: `POST {A}/work/:workId/stop`. */
    readonly stopWork: (analysisId: string, workId: string) => ResultAsync<StoppedWork, ClientError>;
};

const DEFAULT_BACKGROUND_OPTS: BackgroundOpts = { stopWork: (analysisId, workId) => stopWork(analysisId, workId) };

/**
 * Stop one background call. The turn of the call runs on. The stream of the thread gives the end state of the call.
 * A failed stop raises a notice, and the call stays in the list.
 */
export async function stopBackgroundItem(analysisId: string, item: BackgroundItem, opts: BackgroundOpts = DEFAULT_BACKGROUND_OPTS): Promise<void> {
    (await opts.stopWork(analysisId, item.id)).match(
        () => undefined,
        (e) => notify({ kind: "error", text: `Could not stop ${item.title}: ${describeClientError(e)}` }),
    );
}

/** Forget the calls of the thread, for a swap of the open thread. */
export function clearBackground(): void {
    setItems([]);
}
