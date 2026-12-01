import { describe, expect, test } from "bun:test";
import { testRender } from "@opentui/solid";
import type { BoxRenderable, TextareaRenderable } from "@opentui/core";

import type { AnswerRunAskBody, RunAskView } from "../../../api/runs.ts";
import { fallbackCountdown, RunAskPrompt } from "../run_ask_prompt.tsx";
import { useKeymapRoot } from "../../keymap.ts";
import { renderFrame } from "../../../test_support/tui.ts";
import { present } from "../../../lib/present.ts";

const ASK: RunAskView = {
    askId: "ask-1",
    handle: "run-3f9a1c2e",
    question: "Which column holds the batch?",
    options: [
        { id: "a", label: "batch_id" },
        { id: "b", label: "plate" },
    ],
    fallback: "batch_id",
    fallbackOption: "a",
    fallbackAt: "2026-12-02T12:00:00.000Z",
    suggestion: "batch_id, as the sample sheet says.",
};

function settleOf(setup: { renderOnce: () => Promise<void> }): () => Promise<void> {
    return async () => {
        await Promise.sleep(35);
        await setup.renderOnce();
        await setup.renderOnce();
    };
}

function Harness(props: {
    onBox: (r: BoxRenderable) => void;
    onTa: (r: TextareaRenderable) => void;
    onAnswer: (reply: AnswerRunAskBody) => void;
    onAskChat: () => void;
}) {
    useKeymapRoot();
    return (
        <box width="100%" height="100%">
            <textarea
                ref={(r: TextareaRenderable) => {
                    queueMicrotask(() => r.focus());
                    props.onTa(r);
                }}
            />
            <RunAskPrompt ask={ASK} countdown="23h 41m" queuedCount={0} onAnswer={props.onAnswer} onAskChat={props.onAskChat} onFocusReady={props.onBox} />
        </box>
    );
}

describe("RunAskPrompt", () => {
    test("shows the question, the options with the fallback mark, the countdown, and the suggestion", async () => {
        const frame = await renderFrame(() => <RunAskPrompt ask={ASK} countdown="23h 41m" queuedCount={1} inert onAnswer={() => {}} onAskChat={() => {}} />, {
            width: 100,
            height: 10,
        });
        expect(frame).toContain("run-3f9a1c2e asks you");
        expect(frame).toContain("+1 more");
        expect(frame).toContain("Which column holds the batch?");
        expect(frame).toContain("1 batch_id · the fallback");
        expect(frame).toContain("2 plate");
        expect(frame).toContain("In 23h 41m, run-3f9a1c2e takes: batch_id");
        expect(frame).toContain("Suggested by the chat: batch_id, as the sample sheet says.");
    });

    test("an ask with no fallback says that the run waits", async () => {
        const frame = await renderFrame(
            () => (
                <RunAskPrompt
                    ask={{ ...ASK, fallback: undefined, fallbackAt: undefined, suggestion: undefined }}
                    queuedCount={0}
                    inert
                    onAnswer={() => {}}
                    onAskChat={() => {}}
                />
            ),
            { width: 100, height: 10 },
        );
        expect(frame).toContain("The run waits for your answer.");
        expect(frame).not.toContain("accept the fallback");
    });

    test("unfocused, the keys type into the editor; focused, they pick, send, accept, and ask the chat", async () => {
        let box: BoxRenderable | undefined;
        let ta: TextareaRenderable | undefined;
        const replies: AnswerRunAskBody[] = [];
        let chats = 0;
        const setup = await testRender(
            () => <Harness onBox={(r) => (box = r)} onTa={(r) => (ta = r)} onAnswer={(reply) => replies.push(reply)} onAskChat={() => (chats += 1)} />,
            { width: 100, height: 14 },
        );
        const settle = settleOf(setup);
        try {
            await settle();
            setup.mockInput.pressKey("1");
            await settle();
            expect(present(ta).editBuffer.getText()).toBe("1");
            expect(replies).toEqual([]);

            present(box).focus();
            await settle();
            for (const key of ["2", "s", "f", "c"]) {
                setup.mockInput.pressKey(key);
                await settle();
            }
            expect(replies).toEqual([{ kind: "option", id: "b" }, { kind: "answer", text: "batch_id, as the sample sheet says." }, { kind: "fallback" }]);
            expect(chats).toBe(1);
        } finally {
            setup.renderer.destroy();
        }
    });
});

describe("fallbackCountdown", () => {
    test("gives hours and minutes, minutes alone, and now at the deadline", () => {
        const at = Date.parse("2026-12-02T12:00:00.000Z");
        expect(fallbackCountdown("2026-12-02T12:00:00.000Z", at - (23 * 60 + 41) * 60_000)).toBe("23h 41m");
        expect(fallbackCountdown("2026-12-02T12:00:00.000Z", at - 5 * 60_000)).toBe("5m");
        expect(fallbackCountdown("2026-12-02T12:00:00.000Z", at)).toBe("now");
    });
});
