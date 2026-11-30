/**
 * wait — the chat agent waits inside its turn for the next item of the inbox of its thread. The call reads the new
 * items and takes none of them: the turn takes them at its next step boundary, thus the model reads each item one
 * time, as a message. The signal of the thread wakes the call, and a fallback read each second covers a lost signal.
 */

import { ok, type Result } from "neverthrow";
import { z } from "zod";

import { scopeResource } from "../auth/types.js";
import type { ThreadWatches } from "../app/thread-stream.js";
import { readNewItems } from "../inbox/items.js";
import type { KindRegistry } from "../inbox/kinds.js";
import { unwrapOrThrow } from "../lib/result.js";
import type { Querier } from "../state/db.js";
import { defineTool, type Tool, type ToolError } from "./define-tool.js";

/** The longest wait of one call, when the host sets none. */
export const WAIT_CAP_SECONDS = 600;

/** The items that one result names at most. */
const ARRIVED_LIMIT = 20;

/** The title of a message of a person in the result. The message reaches the model as a message, thus its text is not repeated here. */
const USER_MESSAGE_TITLE = "a message of the user";

/** The interval of the fallback read. */
const FALLBACK_MS = 1_000;

export type WaitToolDeps = {
    readonly pool: Querier;
    readonly kinds: KindRegistry;
    readonly watches: ThreadWatches;
    /** The cap of one wait in seconds. Absent: {@link WAIT_CAP_SECONDS}. */
    readonly capSeconds?: number;
};

const inputSchema = z.object({
    timeoutSeconds: z.number().int().min(1).describe("The longest wait in seconds. The host cuts a larger value to its cap."),
});

export type WaitOutput = { readonly arrived: readonly { readonly kind: string; readonly title: string }[]; readonly timedOut: boolean };

export function createWaitTool(deps: WaitToolDeps): Tool<z.infer<typeof inputSchema>, WaitOutput> {
    const capSeconds = deps.capSeconds ?? WAIT_CAP_SECONDS;
    return defineTool({
        id: "wait",
        inline: true,
        description:
            "Wait in this turn until a new message or notification reaches this conversation: the end of a run or a step, the report or the question of an agent, or a message of the user. " +
            `Use it when the user wants a result in this turn. The wait ends at the first arrival, or after timeoutSeconds (at most ${capSeconds}). ` +
            "The result names what arrived. The arrivals then come to you as messages: read them there.",
        inputSchema,
        view: { input: (input) => input, result: (_input, result) => result },
        describeCall: (input) => `${input.timeoutSeconds} s`,
        execute: async (input, ctx): Promise<Result<WaitOutput, ToolError>> => {
            const { threadId } = ctx.session.scope;
            if (threadId === undefined)
                throw new Error(`wait runs only in a thread, and the analysis ${scopeResource(ctx.session.scope).resourceId} gave none.`);
            const deadline = Date.now() + Math.min(input.timeoutSeconds, capSeconds) * 1_000;
            // The watch starts before the first read, thus an item between the read and the wait still wakes the call.
            const watch = await deps.watches.watch(threadId);
            try {
                for (;;) {
                    const items = unwrapOrThrow(await readNewItems(deps.pool, threadId, ARRIVED_LIMIT));
                    if (items.length > 0) {
                        const arrived = items.map((item) => {
                            const entry = deps.kinds.entryOf(item.kind);
                            const title = entry?.audience === "user" ? USER_MESSAGE_TITLE : (entry?.display(item).title ?? item.kind);
                            return { kind: item.kind, title };
                        });
                        return ok({ arrived, timedOut: false });
                    }
                    const remaining = deadline - Date.now();
                    if (remaining <= 0) return ok({ arrived: [], timedOut: true });
                    if (ctx.signal.aborted) throw ctx.signal.reason;
                    await watch.next(Math.min(FALLBACK_MS, remaining), ctx.signal);
                }
            } finally {
                watch.close();
            }
        },
    });
}
