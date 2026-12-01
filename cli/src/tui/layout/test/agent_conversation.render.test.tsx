import { afterEach, describe, expect, test } from "bun:test";
import { testRender } from "@opentui/solid";
import { parseColor } from "@opentui/core";

import { DEFAULT_THEME_ID, GLYPHS, themes } from "../../../lib/design_system.ts";
import { spanFg } from "../../../test_support/tui.ts";
import { WithTerminalSize } from "../../../test_support/terminal_size.tsx";
import { setTheme } from "../../theme.ts";
import type { AgentViewEntry } from "../../hooks/agent_view.ts";
import { AgentConversation } from "../agent_conversation.tsx";

const LIGHT = "github-light";

afterEach(() => setTheme(DEFAULT_THEME_ID));

describe("AgentConversation", () => {
    test("shows the header of the instance, the messages that it got, its turns, and its calls", async () => {
        setTheme(LIGHT);
        const entries: AgentViewEntry[] = [
            {
                kind: "message",
                id: "m1",
                title: "Message to planner",
                detail: "Plan a DE analysis.",
            },
            { kind: "turn", id: "turn-1", state: "running" },
            {
                kind: "call",
                id: "t1",
                name: "read_file",
                detail: "profile.md",
                status: "ok",
                durationMs: 12,
            },
            { kind: "message", id: "m2", title: "Answer to planner", detail: "Mouse." },
        ];
        const setup = await testRender(
            () => (
                <WithTerminalSize>
                    <AgentConversation
                        agent={{
                            handle: "planner",
                            kind: "planner",
                            threadId: "planner-1",
                            state: "asking",
                            generation: 1,
                            lastActiveAt: "2026-12-01T09:00:00.000Z",
                        }}
                        entries={entries}
                        closeKeyLabel="esc"
                    />
                </WithTerminalSize>
            ),
            { width: 100, height: 16 },
        );
        try {
            await setup.renderOnce();
            await Promise.sleep(20);
            await setup.renderOnce();
            const frame = setup.captureCharFrame();
            expect(frame).toContain(
                `planner ${GLYPHS.middot} waits for answer ${GLYPHS.middot} gen 1 ${GLYPHS.middot} read-only ${GLYPHS.middot} esc returns to the chat`,
            );
            expect(frame).toContain(`${GLYPHS.arrowLeft} Message to planner: Plan a DE analysis.`);
            expect(frame).toContain("turn started");
            expect(frame).toContain("read_file profile.md");
            expect(frame).toContain(`${GLYPHS.arrowLeft} Answer to planner: Mouse.`);
            const handle = spanFg(setup, "planner");
            expect(handle && parseColor(themes[LIGHT].colors.fg).equals(handle)).toBe(true);
            const line = spanFg(setup, "Message to planner");
            expect(line && parseColor(themes[LIGHT].colors.fgMuted).equals(line)).toBe(true);
        } finally {
            setup.renderer.destroy();
        }
    });
});
