import { describe, expect, test } from "bun:test";

import { trialOf } from "../lib/case.js";
import { CLAIMS_AN_OPEN_VIEW, drawsView, labelDefect, shownChartReadable } from "../lib/chart.js";

const names = (count: number, length: number): string[] => Array.from({ length: count }, (_, i) => `N${i}_`.padEnd(length, "X"));
const bars = (categories: string[], horizontal: boolean) => {
    const category = { type: "category", data: categories };
    const value = { type: "value" };
    return {
        spec: { xAxis: horizontal ? value : category, yAxis: horizontal ? category : value, series: [{ type: "bar", data: categories.map((_, i) => i + 1) }] },
    };
};

describe("labelDefect", () => {
    test("a chart with few short names has none", () => {
        expect(labelDefect(bars(names(5, 6), false))).toBeUndefined();
        expect(labelDefect(bars(names(8, 30), true))).toBeUndefined();
    });

    test("a long name in capitals that ends at the edge is whole in the picture", () => {
        const spec = {
            grid: { left: 10, right: 40, top: 20, bottom: 40, containLabel: true },
            xAxis: { type: "value" },
            yAxis: { type: "category", data: ["EPITHELIAL_MESENCHYMAL_TRANSITION"], axisLabel: { fontSize: 11 } },
            series: [{ type: "bar", data: [1.4] }],
        };
        expect(labelDefect({ spec })).toBeUndefined();
        expect(labelDefect({ spec: { ...spec, grid: { ...spec.grid, left: -20 } } })).toContain("leaves the picture");
    });

    test("many rows of names overlap", () => {
        expect(labelDefect(bars(names(24, 30), true))).toContain("overlap");
    });

    test("long names under vertical bars leave the picture", () => {
        expect(labelDefect(bars(names(24, 60), false))).toContain("leaves the picture");
    });

    test("names that touch side by side overlap", () => {
        expect(labelDefect(bars(names(10, 30), false))).toContain("overlap");
    });

    const turned = (categories: string[], rotate: number) => {
        const chart = bars(categories, false);
        return { spec: { ...chart.spec, xAxis: { type: "category", data: categories, axisLabel: { rotate } }, grid: { left: "10%", bottom: "45%" } } };
    };

    test("names that run down are measured from their start", () => {
        expect(labelDefect(turned(names(5, 10), -90))).toBeUndefined();
        expect(labelDefect(turned(names(5, 40), -90))).toContain("leaves the picture");
    });

    test("names at an angle are measured in their direction", () => {
        expect(labelDefect(turned(names(5, 10), 45))).toBeUndefined();
        expect(labelDefect(turned(names(5, 60), 45))).toContain("leaves the picture");
        expect(labelDefect(turned(names(50, 10), 45))).toContain("overlap");
    });

    test("an escaped character counts as one character", () => {
        expect(
            labelDefect(
                bars(
                    names(5, 6).map((name) => `${name}&&&`),
                    false,
                ),
            ),
        ).toBeUndefined();
    });

    test("an option that does not draw is a defect", () => {
        expect(labelDefect({ spec: { xAxis: {}, series: [{ type: "nosuch", data: [1] }] } })).toContain("does not draw");
        expect(labelDefect({})).toBe("the chart has no option");
    });
});

describe("shownChartReadable", () => {
    const call = (toolName: string, input: unknown, value: unknown) => ({
        toolCallId: toolName,
        toolName,
        input,
        refused: false,
        output: { outcome: "ok", value },
    });
    const gradeOf = (chartId: string) => {
        const calls = [
            call("draw_chart", bars(names(24, 60), false), { outcome: "drawn", chartId: "chart_bad" }),
            call("draw_chart", bars(names(5, 6), false), { outcome: "drawn", chartId: "chart_good" }),
            call("show_user", { kind: "echart", chartId }, { id: "pres-1" }),
        ];
        // The grader reads only the calls of a step.
        const steps = [{ calls, finishReason: "stop" }] as unknown as Parameters<typeof trialOf>[0];
        return shownChartReadable(trialOf(steps, [], "", "stop"));
    };

    test("grades the chart of the shown id, and not the last draw", () => {
        expect(gradeOf("chart_good").pass).toBe(true);
        expect(gradeOf("chart_bad").detail).toContain("leaves the picture");
        expect(gradeOf("chart_none").detail).toBe("the agent shows a chart that it did not draw");
    });
});

describe("drawsView", () => {
    const grade = drawsView({ type: "heatmap", value: "zscore" });
    const drawWith = (input?: unknown, output: unknown = { outcome: "ok", value: {} }) => {
        const calls = input === undefined ? [] : [{ toolCallId: "c1", toolName: "draw_chart", input, refused: false, output }];
        // The grader reads only the calls of a step.
        const steps = [{ calls, finishReason: "stop" }] as unknown as Parameters<typeof trialOf>[0];
        return trialOf(steps, [], "", "stop");
    };

    test("takes a view whose chart has these members", () => {
        expect(grade(drawWith({ view: { kind: "table", source: { path: "a.csv" }, chart: { type: "heatmap", x: "sample", y: "gene", value: "zscore" } } })).pass).toBe(true);
    });

    test("refuses another chart, no call, a call whose input did not parse, and an option that holds the same words", () => {
        expect(grade(drawWith({ view: { chart: { type: "heatmap", value: "zscore" } } }, null)).pass).toBe(false);
        expect(grade(drawWith({ view: { chart: { type: "dotplot", value: "zscore" } } })).pass).toBe(false);
        expect(grade(drawWith()).pass).toBe(false);
        expect(drawsView({ type: "heatmap" }, { filters: [] })(drawWith({ view: { chart: { type: "heatmap" }, filters: [1] } })).pass).toBe(false);
        expect(grade(drawWith({ spec: { series: [{ type: "heatmap", encode: { value: "zscore" } }] } })).pass).toBe(false);
    });
});

describe("the words that say that a view is open", () => {
    test.each([
        "I opened a live version beside the picture.",
        "I've opened it as a live chart.",
        "The live chart is now open.",
        "It is in a new tab.",
        "The chart is next to the chat.",
    ])("finds the claim: %s", (text) => {
        expect(CLAIMS_AN_OPEN_VIEW.test(text)).toBe(true);
    });

    test.each([
        "Open the card to see each sample as a bar.",
        "I put a live chart on a card that you can open.",
        "The treated bars stand next to the control bars.",
    ])("finds no claim: %s", (text) => {
        expect(CLAIMS_AN_OPEN_VIEW.test(text)).toBe(false);
    });
});
