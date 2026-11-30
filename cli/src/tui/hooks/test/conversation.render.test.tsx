import { afterEach, describe, expect, test } from "bun:test";
import { errAsync, ok, okAsync, type Result } from "neverthrow";
import { For } from "solid-js";
import { testRender } from "@opentui/solid";
import type { ChatFrame } from "@inflexa-ai/harness/contracts/index.js";

import type { ClientError } from "../../../client/api.ts";
import { MessageBlock } from "../../layout/message_block.tsx";
import { messages, send, streamText, streamPartId, resetHotState, type SendOpts } from "../conversation.ts";

// Render-level regression for "streamed text vanishes when the turn finishes" (the symptom: live
// tokens show, then blank at completion). This class of bug only manifests under the real renderer's
// scheduling — a store-only unit test passes even when broken — so it MUST drive testRender. It
// exercises the turn stream: `send` mints the assistant message + streaming text part, the adapter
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
            // Hold the turn open so we can render mid-stream, then release it to finalize.
            let releaseEngine!: () => void;
            const gate = new Promise<void>((resolve) => {
                releaseEngine = resolve;
            });
            // A fake server: its stream sends one delta, parks until released, then ends the turn.
            async function* frames(): AsyncGenerator<Result<ChatFrame, ClientError>> {
                // typecheck-disable-next-line must-use-result -- a yielded Result is consumed by the `for await` of the caller, which the rule cannot follow
                yield ok({ type: "text-delta", text: "streamed reply", source: ROUTE_SOURCE });
                await gate;
                // typecheck-disable-next-line must-use-result -- a yielded Result is consumed by the `for await` of the caller, which the rule cannot follow
                yield ok({ type: "finish", source: ROUTE_SOURCE, finishReason: "stop" });
            }
            const server: SendOpts = {
                startTurn: () => okAsync({ kind: "started" as const, turnId: "turn-1", frames: frames() }),
                postMessage: () => errAsync({ type: "unreachable", reason: "not_running", baseUrl: "http://127.0.0.1:1", cause: null }),
                abortTurn: (_analysisId, _threadId, turnId) => okAsync({ turnId, outcome: "aborting" }),
                fetchTurn: (analysisId, threadId, turnId) =>
                    okAsync({ turnId, threadId, analysisId, startedAt: "2026-10-02T00:00:00.000Z", status: "done", opened: true }),
                rereadTurn: () => errAsync({ type: "http", status: 404, body: { error: "not_found", message: "Turn not found." } }),
                reloadTranscript: () => Promise.resolve(),
                transcript: {
                    fetchThread: () => okAsync(null),
                    fetchMessages: () => okAsync({ messages: [], total: 0, page: 0, perPage: 0, hasMore: false, before: null }),
                },
                healRetract: () => okAsync({ kind: "retracted", messages: 0 }),
            };
            const pending = send({ sessionId: SID, analysisId: AID, userText: "hello" }, server);

            expect(await frameWith("streamed reply")).toContain("streamed reply"); // live streaming visible

            releaseEngine();
            await pending;

            expect(await frameWith("streamed reply")).toContain("streamed reply"); // STILL visible after finalize
            expect(streamPartId()).toBeNull();
        } finally {
            setup.renderer.destroy();
        }
    });
});
