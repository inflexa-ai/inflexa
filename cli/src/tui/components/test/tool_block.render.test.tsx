import { describe, expect, test } from "bun:test";
import { testRender } from "@opentui/solid";
import { For } from "solid-js";

import { MAX_NESTED_ROWS, ToolBlock } from "../tool_block.tsx";
import { frameWhenPainted } from "../../../test_support/tui.ts";
import { WithTerminalSize } from "../../../test_support/terminal_size.tsx";
import { isWhitespace } from "../../../lib/text.ts";

// Frame coverage for the inline-vs-completion-line status placement. captureCharFrame gives characters
// only, which is all these assertions need: the invariant is WHICH ROW the status sits on, and (for the
// narrow case) that a soft-wrap keeps it on screen rather than dropping it.

/** Render `node` at `{width,height}` and poll frames until `needle` paints (the <code> panel parses async). */
async function frameWith(node: Parameters<typeof testRender>[0], width: number, height: number, needle: string): Promise<string> {
    return frameWhenPainted(() => <WithTerminalSize>{node()}</WithTerminalSize>, { width, height }, needle, 2500);
}

/** Index of the first frame row containing `needle`, or -1. */
function rowOf(frame: string, needle: string): number {
    return frame.split("\n").findIndex((line) => line.includes(needle));
}

/** The count of leading spaces of `line` when a character that is not white space follows them, else -1. */
function indentOf(line: string): number {
    let spaces = 0;
    while (line.charAt(spaces) === " ") spaces++;
    const next = line.charAt(spaces);
    return next !== "" && !isWhitespace(next) ? spaces : -1;
}

describe("ToolBlock status placement", () => {
    test("inline form (no result): name and status share one row", async () => {
        const frame = await frameWith(() => <ToolBlock name="grep" detail="src/x.ts" status="ok" durationMs={14} />, 60, 6, "grep");
        const nameRow = frame.split("\n")[rowOf(frame, "grep")];
        // The whole outcome (label + duration) folds onto the name line — nothing drops below it.
        expect(nameRow).toContain("grep");
        expect(nameRow).toContain("ok");
        expect(nameRow).toContain("14ms");
    });

    test("result form (result present): status sits on its own row below the panel", async () => {
        const frame = await frameWith(
            () => <ToolBlock name="read_file" detail="src/db.ts" result="RESULTBODY" filetype="text" status="ok" durationMs={14} />,
            60,
            12,
            "RESULTBODY",
        );
        const nameRow = rowOf(frame, "read_file");
        const bodyRow = rowOf(frame, "RESULTBODY");
        const statusRow = rowOf(frame, "ok");
        // The name row must NOT carry the outcome, and the completion line must fall BELOW the result panel.
        expect(frame.split("\n")[nameRow]).not.toContain("ok");
        expect(bodyRow).toBeGreaterThan(nameRow);
        expect(statusRow).toBeGreaterThan(bodyRow);
    });

    // The sidebar-open chat column is ~40 cols. An inline line longer than that must SOFT-WRAP (the reason
    // the status flows after the name instead of right-aligning), so the outcome survives on the next row
    // rather than being pushed off the edge. Sweep a couple of heights — the wrap is width-, not height-driven,
    // but a doubled/clipped row would only show at some heights.
    for (const height of [6, 8]) {
        test(`inline form at width 40, height ${height}: the status survives the soft-wrap`, async () => {
            const frame = await frameWith(
                () => <ToolBlock name="read_file" detail="src/some/really/long/path/that/should/wrap.ts" status="error" durationMs={320} />,
                40,
                height,
                "read_file",
            );
            expect(frame).toContain("read_file");
            // Both the label and its duration made it onto the wrapped row — the line reflowed, it did not vanish.
            expect(frame).toContain("error");
            expect(frame).toContain("320ms");
        });
    }
});

// The reflow is width-driven, so ONE fixture is swept across widths that produce each form — a single
// width would hide whichever form it does not happen to trigger. The property under test is that
// nothing is ever CUT: a workspace path's tail names the file, and the detail is one opaque harness
// string the block is not allowed to parse, so it cannot elide the middle intelligently.
const LONG_DETAIL = "runs/2026-07-30/step-2/output/summary.md";

describe("ToolBlock detail reflow", () => {
    test("wide terminal: a detail that fits rides the name line", async () => {
        const frame = await frameWith(() => <ToolBlock name="read_file" detail={LONG_DETAIL} status="ok" durationMs={14} />, 120, 6, "read_file");
        const nameRow = frame.split("\n")[rowOf(frame, "read_file")];
        expect(nameRow).toContain(LONG_DETAIL);
        expect(nameRow).toContain("ok");
        expect(nameRow).toContain("14ms");
    });

    test("narrower terminal: the same detail drops to its own row, whole", async () => {
        const frame = await frameWith(() => <ToolBlock name="read_file" detail={LONG_DETAIL} status="ok" durationMs={14} />, 100, 8, "read_file");
        const nameRowIdx = rowOf(frame, "read_file");
        expect(rowOf(frame, LONG_DETAIL)).toBeGreaterThan(nameRowIdx);
        // Only the detail moves. The status stays beside the name, which is what puts it in a
        // near-constant column across split blocks instead of floating behind a variable-length detail.
        expect(frame.split("\n")[nameRowIdx]).toContain("ok");
        expect(frame.split("\n")[nameRowIdx]).not.toContain(LONG_DETAIL);
    });

    // The sidebar-open chat column the spec mandates. The detail is wider than the indented row here,
    // so it soft-wraps INSIDE its own box across two rows. The property is that no character is lost:
    // a `toContain` on the whole string cannot express that, because the wrap splits it — so rejoin the
    // indented rows and compare. Truncation would fail this where a bare glyph check would not.
    test("width 40 (sidebar open): a wrapped detail loses no characters", async () => {
        const frame = await frameWith(() => <ToolBlock name="read_file" detail={LONG_DETAIL} status="ok" durationMs={14} />, 40, 10, "read_file");
        const rejoined = frame
            .split("\n")
            .filter((line) => line.startsWith("  ") && line.trim().length > 0)
            .map((line) => line.trim())
            .join("");
        expect(rejoined).toBe(LONG_DETAIL);
        expect(frame).not.toContain("…");
    });

    // Both subordinate rows carry their indent on a wrapping <box>, because opentui ignores padding on
    // a text renderable — the prop form renders flush against the gutter and silently stops reading as
    // subordinate. Nothing else catches that: the characters are all present either way.
    test("the reflowed detail and the activity row are both indented under the call", async () => {
        const frame = await frameWith(
            () => <ToolBlock name="read_file" detail={LONG_DETAIL} status="running" activity="planner: bash" />,
            100,
            10,
            "read_file",
        );
        const lines = frame.split("\n");
        expect(indentOf(lines[rowOf(frame, LONG_DETAIL)] ?? "")).toBe(2);
        expect(indentOf(lines[rowOf(frame, "planner: bash")] ?? "")).toBe(2);
        // The name line itself stays flush — the marker gutter is what the rows indent under.
        expect(indentOf(lines[rowOf(frame, "read_file")] ?? "")).toBe(0);
    });

    test("a hookless tool with no detail renders exactly as before", async () => {
        const frame = await frameWith(() => <ToolBlock name="search_semantic_scholar" status="ok" durationMs={890} />, 120, 6, "search_semantic_scholar");
        const nameRow = frame.split("\n")[rowOf(frame, "search_semantic_scholar")];
        expect(nameRow).toContain("ok");
        expect(nameRow).toContain("890ms");
    });
});

describe("ToolBlock detail measurement", () => {
    // The fit test measures what is painted AFTER the marker gutter, because `contentWidth` has
    // already subtracted it. Charging the gutter a second time split two cells early — invisible on
    // a wide terminal, and only catchable by a fixture sized into those exact two cells.
    //
    // At width 100: contentWidth = 100 − 40 rail − 2 − 2 gutter = 56. The name line costs
    // 9 (`read_file`) + 1 + 33 (detail) + 13 (status ` ✓ ok · 14ms`) = 56 — a fit by exactly zero
    // cells. Charging the gutter again would make it 58 and push this to its own row.
    test("a detail that fills the line exactly stays on the name line", async () => {
        const exact = "runs/2026-07-30/step-2/out.md.bak";
        expect(exact).toHaveLength(33);

        const frame = await frameWith(() => <ToolBlock name="read_file" detail={exact} status="ok" durationMs={14} />, 100, 8, "read_file");
        expect(frame.split("\n")[rowOf(frame, "read_file")]).toContain(exact);
    });

    // `.length` counts UTF-16 units; a terminal draws an East Asian glyph in two cells. Measuring
    // with the former keeps a line inline that cannot fit, and it then overflows the gutter it was
    // measured to protect. These 24 characters draw 48 columns, so the same string that fits by
    // `.length` (24 + 23 = 47 ≤ 56) must NOT fit by columns (48 + 23 = 71 > 56).
    test("a double-width detail is measured in columns, not code units", async () => {
        const wide = "遺伝子発現解析の結果をまとめた出力ファイル一覧";
        expect(wide.length).toBeLessThan(30);
        expect(Bun.stringWidth(wide)).toBeGreaterThan(40);

        const frame = await frameWith(() => <ToolBlock name="read_file" detail={wide} status="ok" durationMs={14} />, 100, 8, "read_file");
        const nameRowIdx = rowOf(frame, "read_file");
        expect(rowOf(frame, wide)).toBeGreaterThan(nameRowIdx);
        expect(frame.split("\n")[nameRowIdx]).not.toContain(wide);
    });
});

describe("ToolBlock nested calls", () => {
    const call = (n: number) => ({ tool: `lookup_${n}`, status: "ok" as const, durationMs: 120 });

    test("each nested call shows under the call, with its outcome", async () => {
        const nested = [
            { tool: "get_pubmed_articles", label: "GSE12345", status: "ok" as const, durationMs: 420 },
            { tool: "search_geo", status: "error" as const },
        ];
        const frame = await frameWith(
            () => <ToolBlock name="run_script" detail="Fetch PubMed details" status="ok" durationMs={1100} nested={nested} />,
            80,
            8,
            "search_geo",
        );
        const nameRow = rowOf(frame, "run_script");
        const pubmedRow = rowOf(frame, "get_pubmed_articles");
        expect(pubmedRow).toBeGreaterThan(nameRow);
        expect(frame.split("\n")[pubmedRow]).toContain("GSE12345");
        expect(frame.split("\n")[pubmedRow]).toContain("420ms");
        expect(frame.split("\n")[rowOf(frame, "search_geo")]).toContain("error");
    });

    test("past the row cap, the newest calls show and one row counts the rest", async () => {
        const nested = Array.from({ length: MAX_NESTED_ROWS + 3 }, (_, i) => call(i + 1));
        const frame = await frameWith(
            () => <ToolBlock name="run_script" status="ok" nested={nested} nestedDropped={2} />,
            80,
            12,
            `lookup_${MAX_NESTED_ROWS + 3}`,
        );
        expect(frame).toContain("5 earlier calls");
        expect(frame).not.toContain("lookup_3 ");
        expect(frame).toContain("lookup_4");
    });
});

// The renderer is one EventEmitter with the default limit of 10 listeners. A conversation shows one block for
// each tool call, thus a subscription for each block crosses that limit and prints a warning over the TUI.
describe("ToolBlock resize subscription", () => {
    async function resizeListeners(blocks: number): Promise<number> {
        const ids = Array.from({ length: blocks }, (_, i) => i);
        const setup = await testRender(
            () => (
                <WithTerminalSize>
                    <For each={ids}>{(i) => <ToolBlock name={`tool${i}`} status="ok" durationMs={1} />}</For>
                </WithTerminalSize>
            ),
            {
                width: 60,
                height: 40,
            },
        );
        await setup.renderOnce();
        const count = setup.renderer.listenerCount("resize");
        setup.renderer.destroy();
        return count;
    }

    test("the resize listener count does not grow with the number of blocks", async () => {
        expect(await resizeListeners(12)).toBe(await resizeListeners(1));
    });
});

describe("ToolBlock background states", () => {
    test("a call in the background reads `runs in the background`", async () => {
        const frame = await frameWith(
            () => <ToolBlock name="execute_command" status="background" background={{ state: "running" }} />,
            80,
            4,
            "execute_command",
        );
        expect(frame).toContain("runs in the background");
    });

    test("a background call that ended names the turn that took its end", async () => {
        const frame = await frameWith(
            () => <ToolBlock name="execute_command" status="background" background={{ state: "done", endedTurn: 4 }} />,
            80,
            4,
            "execute_command",
        );
        expect(frame).toContain("ended, see turn 4");
        expect(frame).not.toContain("runs in the background");
    });

    test("a background call that failed says so, with no turn when the transcript does not show it", async () => {
        const frame = await frameWith(
            () => <ToolBlock name="execute_command" status="background" background={{ state: "failed" }} />,
            80,
            4,
            "execute_command",
        );
        expect(frame).toContain("failed");
        expect(frame).not.toContain("see turn");
    });
});
