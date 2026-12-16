/**
 * wait — the chat agent waits inside its turn for the named work: a run, an agent, or a background call. The call ends
 * at the first item of that work that wakes the thread, or at a message of the user. An item that wakes nobody, for
 * example a progress note, does not end it. The call takes no item: the turn takes them at its next step boundary,
 * thus the model reads each item one time, as a message. The signal of the thread wakes the call, and a fallback read
 * each second covers a lost signal.
 */

import { ok, type Result } from "neverthrow";
import { z } from "zod";

import { runAgentHandleOf } from "../agents/run-agent.js";
import { analysisScopeOf, scopeResource } from "../auth/types.js";
import type { ThreadWatches } from "../app/thread-stream.js";
import { readNewWakingItems, type InboxItem } from "../inbox/items.js";
import type { KindRegistry } from "../inbox/kinds.js";
import { unwrapOrThrow } from "../lib/result.js";
import type { Querier } from "../state/db.js";
import { defineTool, type Tool, type ToolError } from "./define-tool.js";

/** The longest wait of one call, when the host sets none. */
export const WAIT_CAP_SECONDS = 600;

/** The waking items that one read gives at most. The turn takes the items at each step boundary, thus few are new. */
const READ_LIMIT = 100;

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
    for: z
        .array(z.string().min(1))
        .min(1)
        .max(20)
        .describe("The work to wait for: a run id or run agent handle (run-3f9a1c2e), an agent handle (planner-1), or the short id of a background call."),
    timeoutSeconds: z.number().int().min(1).describe("The longest wait in seconds. The host cuts a larger value to its cap."),
});

export type WaitOutput = { readonly arrived: readonly { readonly kind: string; readonly title: string }[]; readonly timedOut: boolean };

export function createWaitTool(deps: WaitToolDeps): Tool<z.infer<typeof inputSchema>, WaitOutput> {
    const capSeconds = deps.capSeconds ?? WAIT_CAP_SECONDS;
    return defineTool({
        id: "wait",
        inline: true,
        description:
            "Wait in this turn for work that runs: a run, an agent, or a background call. Each work that you start notifies you when it ends, thus " +
            "use wait only when the user wants the result in this turn. Else end your turn, and the notification starts your next turn. " +
            `The wait ends at the report, the question, or the end of the named work, at a message of the user, or after timeoutSeconds (at most ${capSeconds}). ` +
            "The result names what arrived. The arrivals then come to you as messages: read them there.",
        inputSchema,
        view: { input: (input) => input, result: (_input, result) => result },
        describeCall: (input) => `${input.for.join(", ")}, ${input.timeoutSeconds} s`,
        execute: async (input, ctx): Promise<Result<WaitOutput, ToolError>> => {
            const { threadId } = analysisScopeOf(ctx.session.scope);
            if (threadId === undefined)
                throw new Error(`wait runs only in a thread, and the analysis ${scopeResource(ctx.session.scope).resourceId} gave none.`);
            const targets = targetsOf(input.for);
            const deadline = Date.now() + Math.min(input.timeoutSeconds, capSeconds) * 1_000;
            // The watch starts before the first read, thus an item between the read and the wait still wakes the call.
            const watch = await deps.watches.watch(threadId);
            try {
                for (;;) {
                    const items = unwrapOrThrow(await readNewWakingItems(deps.pool, threadId, READ_LIMIT)).filter(
                        (item) => deps.kinds.entryOf(item.kind)?.audience === "user" || namesTarget(item, targets),
                    );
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

const RunIdSchema = z.uuid();

/** The names of the work: a run id also names its run agent. */
function targetsOf(names: readonly string[]): Set<string> {
    return new Set(names.flatMap((name) => (RunIdSchema.safeParse(name).success ? [name, runAgentHandleOf(name)] : [name])));
}

/** The payload fields that name the work of an item: the sender agent, the run, the run agent of a failed run, and the call. */
const TARGET_FIELDS = ["from", "runId", "agent", "shortId", "callId"] as const;

function namesTarget(item: InboxItem, targets: ReadonlySet<string>): boolean {
    return TARGET_FIELDS.some((field) => {
        const value = item.payload[field];
        return typeof value === "string" && targets.has(value);
    });
}
