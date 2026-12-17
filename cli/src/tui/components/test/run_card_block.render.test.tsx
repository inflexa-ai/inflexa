import { afterEach, describe, expect, test } from "bun:test";
import { parseColor } from "@opentui/core";
import { testRender } from "@opentui/solid";

import { DEFAULT_THEME_ID, GLYPHS, themes } from "../../../lib/design_system.ts";
import { setTheme } from "../../theme.ts";
import { renderFrame, spanFg } from "../../../test_support/tui.ts";
import { RunCardBlock } from "../run_card_block.tsx";

describe("RunCardBlock", () => {
    afterEach(() => setTheme(DEFAULT_THEME_ID));

    test("renders live progress and direct Open run and @ actions", async () => {
        const frame = await renderFrame(
            () => (
                <RunCardBlock
                    runId="run-7"
                    title="Differential expression"
                    stepCount={4}
                    state={{ kind: "running", done: 2, total: 4 }}
                    onOpen={() => undefined}
                    onReference={() => undefined}
                />
            ),
            { width: 80, height: 8 },
        );
        expect(frame).toContain("Differential expression");
        expect(frame).toContain(`${GLYPHS.circleHalf} running`);
        expect(frame).toContain("2/4 steps");
        expect(frame).toContain(`[Open run ${GLYPHS.arrowUpRight}]`);
        expect(frame).toContain("[@]");
    });

    test("renders settled status, duration, error, and explicit light-theme colors", async () => {
        setTheme("github-light");
        const setup = await testRender(
            () => (
                <RunCardBlock
                    runId="run-8"
                    title="QC pass"
                    stepCount={3}
                    state={{ kind: "settled", status: "failed", durationMs: 4200, error: "DESeq2 exited 1" }}
                    onOpen={() => undefined}
                />
            ),
            { width: 80, height: 8 },
        );
        try {
            await setup.renderOnce();
            const frame = setup.captureCharFrame();
            expect(frame).toContain("failed");
            expect(frame).toContain("DESeq2 exited 1");
            const actionFg = spanFg(setup, `[Open run ${GLYPHS.arrowUpRight}]`);
            expect(actionFg && parseColor(themes["github-light"].colors.accent).equals(actionFg)).toBe(true);
        } finally {
            setup.renderer.destroy();
        }
    });
});
