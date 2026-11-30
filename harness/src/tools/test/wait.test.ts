/**
 * The `wait` tool against the inbox of a thread. The writer has its own pool, as another process would.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { setTimeout as sleep } from "node:timers/promises";
import { Pool } from "pg";

import { withSchema } from "../../__tests__/setup/postgres.js";
import { createThreadWatches } from "../../app/thread-stream.js";
import { putItem, takeItems } from "../../inbox/items.js";
import { defaultKindRegistry } from "../../inbox/kinds.js";
import { createSignalListener, type SignalListener } from "../../inbox/signals.js";
import { unwrapOrThrow } from "../../lib/result.js";
import { makeSession } from "../../providers/__fixtures__/session.js";
import { createCallLock } from "../../loop/call-lock.js";
import type { ToolContext } from "../define-tool.js";
import { createWaitTool } from "../wait.js";

let pool: Pool;
let writer: Pool;
let listener: SignalListener;
let drop: () => Promise<void>;

beforeEach(async () => {
    ({ pool, drop } = await withSchema("wait-tool"));
    writer = new Pool(pool.options);
    listener = createSignalListener(pool, { fallbackMs: 5_000 });
});

afterEach(async () => {
    await listener.close();
    await writer.end();
    await drop();
});

const kinds = defaultKindRegistry();
const ctx: ToolContext = {
    invocationId: "call-1",
    session: makeSession({ scope: { kind: "analysis", analysisId: "a1", threadId: "t1" } }),
    signal: new AbortController().signal,
    callLock: createCallLock(),
    emit: () => undefined,
};

const waitTool = (capSeconds?: number) => createWaitTool({ pool, kinds, watches: createThreadWatches(() => listener), capSeconds });

const userMessage = (messageId: string, text: string) => kinds.itemOf("user.message", { threadId: "t1", source: "user", payload: { messageId, text } });

describe("wait", () => {
    it("ends within one second on a put from another pool, and leaves the item new", async () => {
        const started = Date.now();
        const waiting = waitTool().execute({ timeoutSeconds: 30 }, ctx);
        await sleep(200);
        unwrapOrThrow(
            await putItem(
                writer,
                kinds.itemOf("call.done", {
                    threadId: "t1",
                    source: "call:c1",
                    payload: { callId: "c1", shortId: "c-1", tool: "generate_plan", summary: "ok" },
                }),
            ),
        );
        const result = (await waiting)._unsafeUnwrap();
        expect(result).toEqual({ arrived: [{ kind: "call.done", title: "generate_plan finished" }], timedOut: false });
        expect(Date.now() - started).toBeLessThan(1_500);
        // The turn takes the item at its next boundary.
        expect(unwrapOrThrow(await takeItems(pool, "t1", { turnId: "turn-1", step: "1:1" })).map((item) => item.kind)).toEqual(["call.done"]);
    });

    it("ends at the timeout with no item", async () => {
        const started = Date.now();
        const result = (await waitTool().execute({ timeoutSeconds: 1 }, ctx))._unsafeUnwrap();
        expect(result).toEqual({ arrived: [], timedOut: true });
        expect(Date.now() - started).toBeGreaterThanOrEqual(1_000);
    });

    it("cuts the timeout to the cap of the host", async () => {
        const started = Date.now();
        const result = (await waitTool(1).execute({ timeoutSeconds: 60 }, ctx))._unsafeUnwrap();
        expect(result.timedOut).toBe(true);
        expect(Date.now() - started).toBeLessThan(2_000);
    });

    it("ends on a message of the user", async () => {
        const waiting = waitTool().execute({ timeoutSeconds: 30 }, ctx);
        await sleep(200);
        unwrapOrThrow(await putItem(writer, userMessage("m1", "Stop waiting")));
        expect((await waiting)._unsafeUnwrap()).toEqual({ arrived: [{ kind: "user.message", title: "a message of the user" }], timedOut: false });
    });

    it("returns at once for an item that is new before the call", async () => {
        unwrapOrThrow(await putItem(writer, userMessage("m2", "Already here")));
        const started = Date.now();
        expect((await waitTool().execute({ timeoutSeconds: 30 }, ctx))._unsafeUnwrap().arrived).toHaveLength(1);
        expect(Date.now() - started).toBeLessThan(1_000);
    });

    it("rejects with the reason of an aborted signal, and closes its watch", async () => {
        const controller = new AbortController();
        const watches = createThreadWatches(() => listener);
        let closed = 0;
        const counting = {
            watch: async (threadId: string) => {
                const watch = await watches.watch(threadId);
                return {
                    ...watch,
                    close: () => {
                        closed += 1;
                        watch.close();
                    },
                };
            },
        };
        const waiting = createWaitTool({ pool, kinds, watches: counting }).execute({ timeoutSeconds: 30 }, { ...ctx, signal: controller.signal });
        await sleep(200);
        const reason = new DOMException("The user stopped the turn.", "AbortError");
        controller.abort(reason);
        await expect(waiting).rejects.toBe(reason);
        expect(closed).toBe(1);
    });

    it("is inline", () => {
        expect(waitTool().inline).toBe(true);
    });
});
