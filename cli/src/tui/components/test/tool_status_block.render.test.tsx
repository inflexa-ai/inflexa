import { afterEach, describe, expect, test } from "bun:test";
import { parseColor } from "@opentui/core";
import { testRender } from "@opentui/solid";

import { DEFAULT_THEME_ID, GLYPHS, themes } from "../../../lib/design_system.ts";
import { setTheme } from "../../theme.ts";
import { WithTerminalSize } from "../../../test_support/terminal_size.tsx";
import { renderFrame, spanFg } from "../../../test_support/tui.ts";
import { summarizeToolGroup, ToolStatusBlock, type ToolCallSummary } from "../tool_status_block.tsx";

const LIGHT = "github-light";

function call(over: Partial<ToolCallSummary> = {}): ToolCallSummary {
    return {
        toolCallId: "c1",
        name: "read_file",
        detail: "counts.csv",
        status: "ok",
        durationMs: 40,
        ...over,
    };
}

describe("summarizeToolGroup", () => {
    test("partitions running, always-visible, and completed calls and sums completed durations", () => {
        const result = summarizeToolGroup([
            call({ toolCallId: "1", status: "ok", durationMs: 120 }),
            call({ toolCallId: "2", status: "ok", durationMs: 80 }),
            call({ toolCallId: "3", status: "error", durationMs: 50 }),
            call({ toolCallId: "4", status: "denied" }),
            call({ toolCallId: "5", status: "background", background: { state: "running" } }),
            call({ toolCallId: "6", status: "running" }),
        ]);
        expect(result.completed.map((c) => c.toolCallId)).toEqual(["1", "2"]);
        expect(result.visible.map((c) => c.toolCallId)).toEqual(["3", "4", "5"]);
        expect(result.running.map((c) => c.toolCallId)).toEqual(["6"]);
        expect(result.totalDurationMs).toBe(200);
    });
});

describe("ToolStatusBlock", () => {
    afterEach(() => setTheme(DEFAULT_THEME_ID));

    test("renders one live tool line while a tool is running, including sub-agent activity", async () => {
        const frame = await renderFrame(
            () => (
                <WithTerminalSize>
                    <ToolStatusBlock
                        calls={[
                            call({ toolCallId: "1", name: "list_files", status: "ok", durationMs: 25 }),
                            call({ toolCallId: "2", name: "execute_command", detail: "Rscript qc.R", status: "running", activity: "computing PCA" }),
                        ]}
                    />
                </WithTerminalSize>
            ),
            { width: 90, height: 8 },
        );
        expect(frame).toContain(`${GLYPHS.circleHalf} Running: execute_command Rscript qc.R ${GLYPHS.middot} 2 tools`);
        expect(frame).toContain(`${GLYPHS.arrowRight} computing PCA`);
        expect(frame).not.toContain("list_files");
    });

    test("renders one collapsed disclosure for completed calls and reveals individual ToolBlocks when expanded", async () => {
        const calls = [
            call({ toolCallId: "1", name: "read_file", detail: "design.tsv", durationMs: 300 }),
            call({ toolCallId: "2", name: "execute_command", detail: "Rscript de.R", durationMs: 900 }),
        ];
        const collapsed = await renderFrame(
            () => (
                <WithTerminalSize>
                    <ToolStatusBlock calls={calls} />
                </WithTerminalSize>
            ),
            { width: 90, height: 10 },
        );
        expect(collapsed).toContain(`${GLYPHS.triangleRight} Ran 2 tools ${GLYPHS.middot} 1.2s`);
        expect(collapsed).not.toContain("design.tsv");

        const expanded = await renderFrame(
            () => (
                <WithTerminalSize>
                    <ToolStatusBlock calls={calls} defaultExpanded={true} />
                </WithTerminalSize>
            ),
            { width: 90, height: 12 },
        );
        expect(expanded).toContain(`${GLYPHS.triangleDown} Ran 2 tools ${GLYPHS.middot} 1.2s`);
        expect(expanded).toContain("read_file design.tsv");
        expect(expanded).toContain("execute_command Rscript de.R");
    });

    test("surfaces error, denied, and background calls visibly even while completed calls stay collapsed", async () => {
        const frame = await renderFrame(
            () => (
                <WithTerminalSize>
                    <ToolStatusBlock
                        calls={[
                            call({ toolCallId: "1", name: "read_file", detail: "ok.csv", status: "ok", durationMs: 50 }),
                            call({ toolCallId: "2", name: "execute_command", detail: "bad.R", status: "error", durationMs: 90 }),
                            call({ toolCallId: "3", name: "execute_command", detail: "rm -rf", status: "denied" }),
                            call({
                                toolCallId: "4",
                                name: "execute_command",
                                detail: "long.R",
                                status: "background",
                                background: { state: "running" },
                            }),
                        ]}
                    />
                </WithTerminalSize>
            ),
            { width: 100, height: 14 },
        );
        expect(frame).toContain(`${GLYPHS.triangleRight} Ran 1 tool ${GLYPHS.middot} 50ms`);
        expect(frame).not.toContain("ok.csv");
        expect(frame).toContain("bad.R");
        expect(frame).toContain("rm -rf");
        expect(frame).toContain("long.R");
    });

    test("paints explicit light-theme foreground colors on disclosure and running labels", async () => {
        setTheme(LIGHT);
        const setup = await testRender(
            () => (
                <WithTerminalSize>
                    <ToolStatusBlock calls={[call({ toolCallId: "1", name: "read_file", detail: "design.tsv", durationMs: 300 })]} />
                </WithTerminalSize>
            ),
            { width: 80, height: 6 },
        );
        try {
            await setup.renderOnce();
            const fg = spanFg(setup, "Ran 1 tool");
            expect(fg).toBeDefined();
            expect(fg && parseColor(themes[LIGHT].colors.fgMuted).equals(fg)).toBe(true);
        } finally {
            setup.renderer.destroy();
        }
    });
});
