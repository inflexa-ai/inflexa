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
    by: { model: "test-model" },
    invocationId: "call-1",
    session: makeSession({ scope: { kind: "analysis", analysisId: "a1", projectId: "p1", threadId: "t1" } }),
    signal: new AbortController().signal,
    callLock: createCallLock(),
    emit: () => undefined,
};

const waitTool = (capSeconds?: number) => createWaitTool({ pool, kinds, watches: createThreadWatches(() => listener), capSeconds });

const userMessage = (messageId: string, text: string) => kinds.itemOf("user.message", { threadId: "t1", source: "user", payload: { messageId, text } });

describe("wait", () => {
    it("ends within one second on a put from another pool, and leaves the item new", async () => {
        const started = Date.now();
        const waiting = waitTool().execute({ for: ["c-1"], timeoutSeconds: 30 }, ctx);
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
        const result = (await waitTool().execute({ for: ["planner-1"], timeoutSeconds: 1 }, ctx))._unsafeUnwrap();
        expect(result).toEqual({ arrived: [], timedOut: true });
        expect(Date.now() - started).toBeGreaterThanOrEqual(1_000);
    });

    it("cuts the timeout to the cap of the host", async () => {
        const started = Date.now();
        const result = (await waitTool(1).execute({ for: ["planner-1"], timeoutSeconds: 60 }, ctx))._unsafeUnwrap();
        expect(result.timedOut).toBe(true);
        expect(Date.now() - started).toBeLessThan(2_000);
    });

    it("ends on a message of the user", async () => {
        const waiting = waitTool().execute({ for: ["planner-1"], timeoutSeconds: 30 }, ctx);
        await sleep(200);
        unwrapOrThrow(await putItem(writer, userMessage("m1", "Stop waiting")));
        expect((await waiting)._unsafeUnwrap()).toEqual({ arrived: [{ kind: "user.message", title: "a message of the user" }], timedOut: false });
    });

    it("returns at once for an item that is new before the call", async () => {
        unwrapOrThrow(await putItem(writer, userMessage("m2", "Already here")));
        const started = Date.now();
        expect((await waitTool().execute({ for: ["planner-1"], timeoutSeconds: 30 }, ctx))._unsafeUnwrap().arrived).toHaveLength(1);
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
        const waiting = createWaitTool({ pool, kinds, watches: counting }).execute(
            { for: ["planner-1"], timeoutSeconds: 30 },
            { ...ctx, signal: controller.signal },
        );
        await sleep(200);
        const reason = new DOMException("The user stopped the turn.", "AbortError");
        controller.abort(reason);
        await expect(waiting).rejects.toBe(reason);
        expect(closed).toBe(1);
    });

    it("ignores an item of other work and an item that wakes nobody, and ends on the report of the named agent", async () => {
        const agentItem = (kind: string, from: string, payload: Record<string, string | number>) =>
            kinds.itemOf(kind, { threadId: "t1", source: `instance:${from}`, payload: { from, instance: `thread-${from}`, generation: 1, ...payload } });
        const waiting = waitTool().execute({ for: ["planner-1"], timeoutSeconds: 3 }, ctx);
        await sleep(200);
        unwrapOrThrow(await putItem(writer, agentItem("agent.progress", "planner-1", { seq: "p1", text: "Half done." })));
        unwrapOrThrow(await putItem(writer, agentItem("agent.report", "analogy-1", { text: "Done." })));
        await sleep(1_200);
        unwrapOrThrow(await putItem(writer, agentItem("agent.report", "planner-1", { text: "The plan is ready." })));
        const result = (await waiting)._unsafeUnwrap();
        expect(result.timedOut).toBe(false);
        expect(result.arrived.map((item) => item.kind)).toEqual(["agent.report"]);
    });

    it("ends on the report of the run agent of a named run id", async () => {
        const runId = "3f9a1c2e-0000-4000-8000-000000000001";
        const waiting = waitTool().execute({ for: [runId], timeoutSeconds: 30 }, ctx);
        await sleep(200);
        unwrapOrThrow(
            await putItem(
                writer,
                kinds.itemOf("agent.report", {
                    threadId: "t1",
                    source: "instance:run-thread",
                    payload: { from: "run-3f9a1c2e", instance: "run-thread", generation: 1, text: "The run ended." },
                }),
            ),
        );
        expect((await waiting)._unsafeUnwrap().arrived.map((item) => item.kind)).toEqual(["agent.report"]);
    });

    it("is inline", () => {
        expect(waitTool().inline).toBe(true);
    });
});
