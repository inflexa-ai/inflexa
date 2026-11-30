import { afterEach, describe, expect, test } from "bun:test";
import { okAsync } from "neverthrow";
import { For } from "solid-js";
import { testRender } from "@opentui/solid";

import type { ThreadStreamEvent } from "../../../api/conversation.ts";
import { channelOf } from "../../../test_support/stream.ts";
import { MessageBlock } from "../../layout/message_block.tsx";
import { messages, openThreadStream, streamText, streamPartId, resetHotState, type ThreadStreamOpts } from "../conversation.ts";

// Render-level regression for "streamed text vanishes when the turn finishes" (the symptom: live
// tokens show, then blank at completion). This class of bug only manifests under the real renderer's
// scheduling — a store-only unit test passes even when broken — so it MUST drive testRender. It
// exercises the thread stream: the first delta mints the assistant message + streaming text part, the adapter
// accumulates deltas into `streamText`, and the `done` summary flushes a FRESH object into the store. The
// markdown parse is async, so we poll frames for the expected text.
const SID = "s1";
const AID = "a1";
const ROUTE_SOURCE = { agentId: "chat", callPath: ["chat"] };

afterEach(() => resetHotState());

describe("streamed assistant text survives finalization (rendered)", () => {
    test("the reply is visible mid-stream and after the turn completes", async () => {
        resetHotState();
        const setup = await testRender(
            () => (
                <box flexDirection="column">
                    <For each={messages}>
                        {(m, i) => <MessageBlock index={i() + 1} role={m.role} parts={m.parts} streamPartId={streamPartId} streamText={streamText} />}
                    </For>
                </box>
            ),
            { width: 50, height: 16 },
        );
        // Render frames on real timers until `frame` contains `needle`, or fail after `timeoutMs` —
        // the markdown renderable parses asynchronously, so the text appears a frame or two later.
        const frameWith = async (needle: string, timeoutMs = 2000): Promise<string> => {
            const start = Date.now();
            for (;;) {
                await setup.renderOnce();
                const f = setup.captureCharFrame();
                if (f.includes(needle) || Date.now() - start > timeoutMs) return f;
                await Promise.sleep(10);
            }
        };
        try {
            // The stream of the thread gives one delta, then the case renders mid-stream, then the end of the turn.
            const channel = channelOf<ThreadStreamEvent>();
            const stream: ThreadStreamOpts = {
                streamThread: () => okAsync(channel.frames),
                fetchBackground: () => okAsync({ items: [], total: 0, page: 0, perPage: 0, hasMore: false }),
                fetchAgents: () => okAsync({ agents: [], total: 0, page: 0, perPage: 0, hasMore: false }),
                fetchTurn: (analysisId, threadId, turnId) =>
                    okAsync({ turnId, threadId, analysisId, startedAt: "2026-10-02T00:00:00.000Z", status: "done", opened: true }),
                sleep: (_ms, signal) => new Promise((resolve) => signal.addEventListener("abort", () => resolve(), { once: true })),
            };
            void openThreadStream(AID, SID, stream);
            await channel.send({ type: "turn-started", turnId: "turn-1", origin: "user", openedAt: new Date().toISOString(), cursor: "c1" });
            await channel.send({ type: "frame", turnId: "turn-1", frame: { type: "text-delta", text: "streamed reply", source: ROUTE_SOURCE }, cursor: "c2" });

            expect(await frameWith("streamed reply")).toContain("streamed reply"); // live streaming visible

            await channel.send({ type: "frame", turnId: "turn-1", frame: { type: "finish", source: ROUTE_SOURCE, finishReason: "stop" }, cursor: "c3" });
            await channel.send({ type: "turn-ended", turnId: "turn-1", outcome: "done", cursor: "c4" });

            expect(await frameWith("streamed reply")).toContain("streamed reply"); // STILL visible after finalize
            expect(streamPartId()).toBeNull();
        } finally {
            setup.renderer.destroy();
        }
    });
});
