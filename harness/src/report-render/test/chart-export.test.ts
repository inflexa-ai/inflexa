// oxlint-disable-next-line eslint-js/no-restricted-syntax -- one XML tag of the SVG, with its attributes
const XML_TAG = /<[a-zA-Z][^>]*>/g;
// oxlint-disable-next-line eslint-js/no-restricted-syntax -- the well-formed tag grammar that the XML reader of the file accepts
const WELL_FORMED_TAG = /^<[a-zA-Z][\w:-]*(\s+[\w:-]+="[^"]*")*\s*\/?>$/;
// oxlint-disable-next-line eslint-js/no-restricted-syntax -- the id attribute of one SVG element
const SVG_ID = /id="([^"]+)"/g;
// oxlint-disable-next-line eslint-js/no-restricted-syntax -- the page count of the wrapped legend, drawn as text
const PAGE_COUNT_TEXT = />1\/\d+<\/text>/;
// oxlint-disable-next-line eslint-js/no-restricted-syntax -- the straight line segment that one series draws
const LINE_PATH = /<path d="M([\d.]+) ([\d.]+)L([\d.]+) ([\d.]+)"([^>]*)>/g;
// oxlint-disable-next-line eslint-js/no-restricted-syntax -- the axis line that the chart draws in the ink color with a round cap
const AXIS_PATH = /<path d="M([\d.]+) ([\d.]+)L([\d.]+) ([\d.]+)"[^>]*stroke="#222222"[^>]*stroke-linecap/g;
// oxlint-disable-next-line eslint-js/no-restricted-syntax -- the rotated title of the y axis, read for its x from the transform matrix
const TITLE_MATRIX = /transform="matrix\(0,-1,1,0,(-?[\d.]+),[^)]*\)"[^>]*>GO biological process</;
// oxlint-disable-next-line eslint-js/no-restricted-syntax -- the positioned text element, read for its origin and its inner text
const TEXT_EXTENTS = /<text[^>]*?(?:\sx="(-?[\d.]+)")?[^>]*transform="translate\((-?[\d.]+) (-?[\d.]+)\)"[^>]*>([^<]*)<\/text>/g;
// oxlint-disable-next-line eslint-js/no-restricted-syntax -- one text element of the SVG, read for its inner text
const TEXT_CONTENT = />([^<]*)<\/text>/g;
// oxlint-disable-next-line eslint-js/no-restricted-syntax -- the positioned label that the axis paints over the grid, read for its origin
const PAINT_ORDER_LABEL = /<text[^>]*?y="(-?[\d.]+)"[^>]*transform="translate\((-?[\d.]+) (-?[\d.]+)\)"[^>]*paint-order="stroke"[^>]*>10<\/text>/g;

import { textOf } from "../../lib/unknown-text.js";
import { describe, expect, it } from "bun:test";
import * as echarts from "echarts";

import type { ChartBlock } from "../../contracts/report-blocks.js";
import { deriveChart, type ChartRow, type EchartOption } from "../chart.js";
import { onePathLayers, plottedPoints, renderChartSvg, thinPointLayers } from "../chart-export.js";
import { exportOption, SIZED_SERIES_MEMBER } from "../chart-renderers.js";
import {
    CHART_EXPORT_SIZES,
    chartPageSize,
    CHART_INK,
    CHART_PAGE_TEXT_PX,
    CHART_PALETTE,
    CHART_PRINT_TEXT_PX,
    CHART_SLIDE_TEXT_PX,
    COLOR_SCALE_BAND_PCT,
    exportSizeFor,
    SCATTER_CROWD_ROWS,
} from "../design.js";
import { optionArray, optionAt, optionEntry, optionNumber, optionOf, optionsOf } from "./options.js";

/** The eight cell types of the Kang composition, one bar series each. */
const KANG_TYPES = ["B cells", "CD14+ Monocytes", "CD4 T cells", "CD8 T cells", "Dendritic cells", "FCGR3A+ Monocytes", "Megakaryocytes", "NK cells"];

/** A facet of two panels over eight donors, with the bottom legend of eight cell types and the x title of the facet. */
const FACETED_LEGEND: EchartOption = {
    grid: [
        { left: "5%", top: "10%", width: "44%", height: "70%", outerBoundsMode: "same", outerBoundsContain: "all" },
        { left: "52%", top: "10%", width: "44%", height: "70%", outerBoundsMode: "same", outerBoundsContain: "all" },
    ],
    xAxis: [0, 1].map((gridIndex) => ({ type: "category", gridIndex, data: ["patient_101", "patient_1015"], axisLabel: { interval: 0, rotate: 45 } })),
    yAxis: [0, 1].map((gridIndex) => ({ type: "value", gridIndex })),
    graphic: [
        { type: "text", left: "5%", top: "3%", style: { text: "control", fontSize: CHART_PAGE_TEXT_PX } },
        { type: "text", left: "center", bottom: "8%", style: { text: "Donor", fontSize: CHART_PAGE_TEXT_PX } },
    ],
    legend: { bottom: 0 },
    series: KANG_TYPES.flatMap((name) => [0, 1].map((index) => ({ type: "bar", name, xAxisIndex: index, yAxisIndex: index, data: [1, 2] }))),
};

/** The facet of `FACETED_LEGEND` with twenty-eight names in its legend: more lines than the single column holds. */
const CROWDED_LEGEND: EchartOption = {
    ...FACETED_LEGEND,
    series: Array.from({ length: 28 }, (_, index) => `Cell type number ${index + 1}`).flatMap((name) =>
        [0, 1].map((index) => ({ type: "bar", name, xAxisIndex: index, yAxisIndex: index, data: [1, 2] })),
    ),
};

/** A scatter whose point names carry a series for two export widths beside the page series. */
const SIZED_NAMES: EchartOption = {
    xAxis: { type: "value" },
    yAxis: { type: "value" },
    series: [
        { type: "scatter", name: "Points", data: [[1, 2]] },
        { type: "scatter", id: "Point names", name: "Point names", symbolSize: 0, data: [{ name: "a", value: [1.5, 2] }] },
    ],
    [SIZED_SERIES_MEMBER]: {
        ids: ["Point names"],
        widths: { "336": [{ type: "scatter", id: "Point names", name: "Point names", symbolSize: 0, data: [{ name: "a", value: [1, 3] }] }], "692": [] },
    },
};

/**
 * The height of the band of a bottom legend of some lines in an export: one line pitch of the text and the
 * item gap of the theme for each line, and one text size of room under the lowest line.
 */
function legendBandPx(lines: number, textPx: number): number {
    return Math.round(lines * (textPx * 1.25 + 16) + textPx);
}

/** A line whose area fills with a gradient. The grid clips the line, thus the SVG holds a gradient and a clip path. */
const GRADIENT_OPTION: EchartOption = {
    xAxis: { type: "category", data: ["a", "b", "c"], name: "Day", nameLocation: "middle", nameGap: 34 },
    yAxis: { type: "value", name: "Level" },
    series: [
        {
            type: "line",
            name: "Level",
            data: [1, 3, 2],
            areaStyle: {
                color: {
                    type: "linear",
                    x: 0,
                    y: 0,
                    x2: 0,
                    y2: 1,
                    colorStops: [
                        { offset: 0, color: "#0072b2" },
                        { offset: 1, color: "#ffffff" },
                    ],
                },
            },
        },
    ],
};

/** The SVG text of one column export, or the failure of the test. */
function svgOf(option: EchartOption, size: "single" | "double" = "single"): string {
    return renderChartSvg(echarts, option, CHART_EXPORT_SIZES[size])._unsafeUnwrap();
}

describe("the SVG export", () => {
    it("sets the text at 7 points at the column width", () => {
        const svg = svgOf({ xAxis: { type: "category", data: ["a", "b"] }, yAxis: { type: "value", name: "Count" }, series: [{ type: "bar", data: [1, 2] }] });
        expect(svg).toContain(`${CHART_PRINT_TEXT_PX}px`);
        expect(CHART_PRINT_TEXT_PX).toBeCloseTo((7 * 96) / 72, 2);
    });

    it("gives byte-identical files for one option, whatever the chart runtime drew before", () => {
        const first = svgOf(GRADIENT_OPTION);
        // A render in between moves the instance counter and the class counter of the chart runtime.
        svgOf({ ...GRADIENT_OPTION, series: [{ type: "bar", data: [4, 5, 6] }] }, "double");
        const second = svgOf(GRADIENT_OPTION);

        expect(first).toContain("linearGradient");
        expect(first).toContain("clipPath");
        expect(second).toBe(first);
    });

    it("writes each start tag as a sequence of double-quoted attributes, thus the file parses as XML", () => {
        for (const option of [GRADIENT_OPTION, { ...GRADIENT_OPTION, legend: { bottom: 0, data: ["Level"] } }]) {
            const svg = svgOf(option);
            const tags = svg.match(XML_TAG) ?? [];
            expect(tags.length).toBeGreaterThan(10);
            // A double quote inside an attribute value ends the value early, and an XML reader then refuses the file.
            expect(tags.filter((tag) => !WELL_FORMED_TAG.test(tag))).toEqual([]);
        }
    });

    it("gives each definition an id with no number of the instance, thus each reference still resolves", () => {
        const svg = svgOf(GRADIENT_OPTION);
        expect(svg).not.toContain("zr");
        expect([...svg.matchAll(SVG_ID)].map((match) => match[1])).toEqual(["part-0", "part-1"]);
        // A clip path and a gradient each carry an id, and an element names it in a `url(#...)`.
        for (const id of svg.matchAll(SVG_ID)) {
            expect(svg).toContain(`url(#${String(id[1])})`);
        }
    });

    it("states the column size in millimeters on the root, and keeps the pixel space in the view box", () => {
        const single = svgOf(GRADIENT_OPTION);
        expect(single.startsWith('<svg width="89mm" height="67mm"')).toBe(true);
        expect(single).toContain('viewBox="0 0 336 253"');
        const double = svgOf(GRADIENT_OPTION, "double");
        expect(double.startsWith('<svg width="183mm" height="92mm"')).toBe(true);
        expect(double).toContain('viewBox="0 0 692 348"');
    });

    it("draws no toolbox and no tooltip, and sets the text at the print size", () => {
        const plain = svgOf(GRADIENT_OPTION);
        const decorated = svgOf({ ...GRADIENT_OPTION, tooltip: { trigger: "item" }, toolbox: { feature: { saveAsImage: {} } } });
        expect(decorated).toBe(plain);
        expect(plain).toContain(`font-size:${CHART_PRINT_TEXT_PX}px`);
        expect(plain).toContain("Helvetica");
        // The axis lines and the series draw, thus the file is a whole figure.
        expect(plain).toContain(">Day<");
        expect(plain).toContain(">Level<");
    });

    it("draws the violin outline and the interval through the bound renderers", () => {
        const rows: ChartRow[] = [];
        for (let index = 0; index < 20; index += 1) rows.push({ k: index % 2 === 0 ? "a" : "b", v: (index * 7) % 11 });
        const block: ChartBlock = {
            kind: "chart",
            id: "v1",
            binding: { kind: "artifact-table", path: "t.csv", hash: "sha256:00" },
            chartType: "violin",
            encoding: { x: "k", y: "v" },
        };
        const inline = deriveChart(block, rows, undefined)._unsafeUnwrap().option;
        const svg = svgOf(inline);
        expect(svg.split("<polygon ").length - 1).toBe(2);
        expect(svg).toContain("<circle");
    });
});

describe("the seeded sequence of one export", () => {
    it("puts the original Math.random back after a render that the chart runtime refuses", () => {
        const original = Math.random;
        // The registry holds no renderer under this name, thus the chart runtime throws inside the render.
        const broken = { xAxis: { type: "value" }, yAxis: { type: "value" }, series: [{ type: "custom", renderItem: "no-such-renderer", data: [[1, 2]] }] };
        expect(renderChartSvg(echarts, broken, CHART_EXPORT_SIZES.single).isErr()).toBe(true);
        expect(Math.random).toBe(original);
    });

    it("puts the original Math.random back after a render that succeeds", () => {
        const original = Math.random;
        expect(renderChartSvg(echarts, GRADIENT_OPTION, CHART_EXPORT_SIZES.single).isOk()).toBe(true);
        expect(Math.random).toBe(original);
    });
});

describe("a crowded point layer", () => {
    const cells: ChartRow[] = Array.from({ length: 12_000 }, (_, i) => ({
        x: Math.sin(i * 12.9898) * 40,
        y: Math.cos(i * 78.233) * 7 + 3,
        score: i % 100,
        arm: `arm ${String(i % 3)}`,
    }));
    const size = chartPageSize(320);
    const optionWith = (channel: { group: string } | { color: string }): EchartOption => {
        const block: ChartBlock = {
            kind: "chart",
            id: "cloud",
            binding: { kind: "artifact-table", path: "cells.csv", hash: "sha256:ab" },
            chartType: "scatter",
            encoding: { x: "x", y: "y", ...channel },
        };
        return deriveChart(block, cells, ["x", "y", "score", "arm"])._unsafeUnwrap().option;
    };
    const svgOf = (option: EchartOption): string => renderChartSvg(echarts, option, size)._unsafeUnwrap();
    const textsOf = (svg: string): string[] =>
        svg
            .split("</text>")
            .slice(0, -1)
            .map((before) => before.slice(before.lastIndexOf(">") + 1));

    it("keeps the axes when it keeps one point for each pixel", () => {
        const option = optionWith({ group: "arm" });

        const thinned = thinPointLayers(echarts, option, size)._unsafeUnwrap();

        expect(plottedPoints(option)).toBe(12_000);
        expect(plottedPoints(thinned)).toBeLessThan(12_000);
        expect(textsOf(svgOf(onePathLayers(thinned)))).toEqual(textsOf(svgOf(option)));
    });

    it("draws each group as one path, and keeps the color of each point on a scale", () => {
        const pathsOf = (option: EchartOption): number => svgOf(option).split("<path").length;

        expect(pathsOf(onePathLayers(optionWith({ group: "arm" })))).toBeLessThan(100);
        const scaled = optionWith({ color: "score" });
        expect(onePathLayers(scaled)).toBe(scaled);
    });
});

describe("a point layer with its own axis or its own points", () => {
    const size = chartPageSize(320);

    it("keeps one point for each pixel of a log axis that also has a point at 0 and below", () => {
        const spread = Array.from({ length: 12_000 }, (_, i) => [10 ** (-6 * ((i * 0.618034) % 1)), 1 + (i % 5)]);
        const option: EchartOption = {
            xAxis: { type: "log" },
            yAxis: { type: "value" },
            series: [{ type: "scatter", data: [[-5, 2], [0, 1], [1_000, 5], ...spread] }],
        };

        const thinned = thinPointLayers(echarts, option, size)._unsafeUnwrap();

        const chart = echarts.init(null, size.theme, { renderer: "svg", ssr: true, width: size.widthPx, height: size.heightPx });
        chart.setOption(exportOption(option, size.textPx, size.widthPx, size.heightPx));
        const pixels = new Set(spread.map((point) => String(chart.convertToPixel({ seriesIndex: 0 }, point).map(Math.floor))));
        chart.dispose();
        // The points at the ends of the axes stay too.
        const extra = plottedPoints(thinned) - pixels.size;
        expect(extra).toBeGreaterThanOrEqual(0);
        expect(extra).toBeLessThanOrEqual(6);
    });

    it("keeps the color and the size of a single point", () => {
        const option: EchartOption = {
            xAxis: { type: "value" },
            yAxis: { type: "value" },
            series: [
                {
                    type: "scatter",
                    data: [
                        { value: [1, 1], itemStyle: { color: "#ff0000" } },
                        { value: [2, 2], itemStyle: { color: "#00ff00" } },
                    ],
                },
                {
                    type: "scatter",
                    data: [
                        { name: "small", value: [1, 2], symbolSize: 4 },
                        { name: "large", value: [2, 1], symbolSize: 24 },
                    ],
                },
            ],
        };
        const drawnOf = (drawn: EchartOption): string => renderChartSvg(echarts, drawn, size)._unsafeUnwrap();

        expect(drawnOf(onePathLayers(option))).toBe(drawnOf(option));
    });
});

describe("the count of plotted points", () => {
    it("counts the drawn coordinates for the bound, and never an empty slot", () => {
        const slots: (number | null)[] = [];
        for (let index = 0; index <= SCATTER_CROWD_ROWS; index += 1) slots.push(index % 1000 === 0 ? 1 : null);
        const sparse = {
            xAxis: { type: "category", data: slots.map((_slot, index) => `c${index}`) },
            yAxis: { type: "value" },
            series: [{ type: "bar", stack: "total", data: slots }],
        };
        expect(plottedPoints(sparse)).toBe(11);
    });

    it("counts each coordinate of a radar polygon for the bound", () => {
        const value: number[] = [];
        for (let index = 0; index <= SCATTER_CROWD_ROWS; index += 1) value.push(index % 7);
        const radar = {
            radar: { indicator: value.map((_cell, index) => ({ name: `i${index}`, max: 7 })) },
            series: [{ type: "radar", data: [{ name: "one", value }] }],
        };
        expect(plottedPoints(radar)).toBe(SCATTER_CROWD_ROWS + 1);
    });

    it("refuses an option that the chart runtime cannot draw", () => {
        // The registry holds no renderer under this name, thus the chart runtime calls the string as a function.
        const broken = { xAxis: { type: "value" }, yAxis: { type: "value" }, series: [{ type: "custom", renderItem: "no-such-renderer", data: [[1, 2]] }] };
        expect(renderChartSvg(echarts, broken, CHART_EXPORT_SIZES.single)._unsafeUnwrapErr()).toContain("no-such-renderer");
    });
});

describe("the export option", () => {
    const VECTOR: readonly EchartOption[] = [
        GRADIENT_OPTION,
        { ...GRADIENT_OPTION, tooltip: { trigger: "item" }, toolbox: { right: 0 } },
        { ...GRADIENT_OPTION, legend: { bottom: 0 }, grid: { top: "8%", bottom: "20%" } },
        { ...GRADIENT_OPTION, legend: { show: false }, grid: { top: "8%" } },
        {
            grid: { containLabel: true },
            xAxis: { type: "category", data: ["Hypoxia", "Glycolysis", "Angiogenesis", "p53 pathway", "G2M checkpoint", "Apoptosis"] },
            yAxis: { type: "value" },
            visualMap: { type: "continuous", min: -1.6, max: 1.6, calculable: false, text: ["Mito reads of each library (%)\n1.6", "−1.6"] },
            series: [],
        },
        {
            grid: [{ left: "0%" }, { left: "50%" }],
            xAxis: [
                { type: "value", name: "x", nameGap: 34, gridIndex: 0 },
                { type: "value", gridIndex: 1 },
            ],
            yAxis: [
                { type: "value", gridIndex: 0 },
                { type: "value", gridIndex: 1 },
            ],
            graphic: [{ type: "text", left: "0%", top: "0%", style: { text: "s1", fontSize: CHART_PAGE_TEXT_PX } }],
            legend: { bottom: 0 },
            series: [],
        },
        {
            grid: [{ width: "30%" }, { width: 90 }],
            xAxis: [
                { type: "category", data: ["Oxidative phosphorylation", "Interferon gamma response"], gridIndex: 0 },
                { type: "category", data: ["a", "b"], gridIndex: 1 },
            ],
            yAxis: [
                { type: "value", gridIndex: 0 },
                { type: "value", gridIndex: 1 },
            ],
            series: [],
        },
        {
            xAxis: { type: "log", name: "Hazard ratio", nameGap: 34 },
            yAxis: [
                { type: "category", data: ["Karnofsky score\n(physician)"] },
                { type: "category", position: "right", offset: 120, data: ["1.02 (1.00–1.04)"] },
            ],
            series: [],
        },
        {
            xAxis: { type: "category", data: ["B cells"] },
            yAxis: { type: "value" },
            graphic: [
                {
                    type: "group",
                    right: 8,
                    top: 20,
                    children: [
                        { type: "text", x: 0, y: 0, style: { text: "Count", fontSize: CHART_PAGE_TEXT_PX } },
                        { type: "circle", shape: { cx: 3, cy: 20, r: 3 } },
                        { type: "group", children: [{ type: "text", x: 12, y: 20, style: { text: "10", fontSize: CHART_PAGE_TEXT_PX } }] },
                    ],
                },
            ],
            series: [],
        },
        FACETED_LEGEND,
        SIZED_NAMES,
        CROWDED_LEGEND,
    ];

    /** The fixture option at a place of the vector list. */
    function vectorAt(place: number): EchartOption {
        const option = VECTOR[place];
        if (option === undefined) throw new Error("the vector holds no option at that place");
        return option;
    }

    it("takes the series of the export width in place of the page series of the sized ids", () => {
        const names = (option: EchartOption): unknown[] => optionArray(option, "series").map((series) => [series.name, series.data]);
        const single = exportOption(SIZED_NAMES, CHART_PRINT_TEXT_PX, 336, 253);
        expect(names(single)).toEqual([
            ["Points", [[1, 2]]],
            ["Point names", [{ name: "a", value: [1, 3] }]],
        ]);
        expect(single[SIZED_SERIES_MEMBER]).toBeUndefined();
        // No name finds a place at the double column, thus the export drops the page series of the names.
        expect(names(exportOption(SIZED_NAMES, CHART_PRINT_TEXT_PX, 692, 348))).toEqual([["Points", [[1, 2]]]]);
        // The member holds no series of the slide width, thus the slide keeps the page series.
        expect(names(exportOption(SIZED_NAMES, CHART_SLIDE_TEXT_PX, 1920, 1080))).toEqual(names(SIZED_NAMES));
    });

    it("scales the text of each child of a graphic group, thus a size legend prints at the export text size", () => {
        const print = exportOption(vectorAt(8), CHART_PRINT_TEXT_PX, 336, 253);
        const group = optionArray(print, "graphic")[0];
        if (group === undefined) throw new Error("the option holds no graphic group");
        const [title, circle, inner] = optionArray(group, "children");
        if (title === undefined || inner === undefined) throw new Error("the group holds no title and inner group");
        expect(optionAt(title, "style").fontSize).toBe(CHART_PRINT_TEXT_PX);
        expect(circle).toEqual({ type: "circle", shape: { cx: 3, cy: 20, r: 3 } });
        const firstChild = optionArray(inner, "children")[0]?.style;
        expect(optionNumber(optionOf(firstChild).fontSize)).toBe(CHART_PRINT_TEXT_PX);
    });

    it("holds the lowest row of facet panels and the x title above the band of a legend that wraps at the column width", () => {
        const print = exportOption(FACETED_LEGEND, CHART_PRINT_TEXT_PX, 336, 253);
        const grids = optionArray(print, "grid");
        // The eight names of the legend take three lines at the single column.
        const band = legendBandPx(3, CHART_PRINT_TEXT_PX);
        const room = 253 - band - Math.round(CHART_PRINT_TEXT_PX * 1.6);
        for (const grid of grids) {
            // Each panel keeps its labels inside its own box, and the box ends over the title and the legend.
            expect(grid.outerBoundsMode).toBe("same");
            expect(grid.top).toBe("10%");
            expect(((Number.parseFloat(textOf(grid.top)) + Number.parseFloat(textOf(grid.height))) * 253) / 100).toBeCloseTo(room, 1);
        }
        const title = optionArray(print, "graphic").find((element) => element.bottom !== undefined);
        expect(title?.bottom).toBe(band);
        // The slide holds the eight names on one line, and its panels keep their boxes.
        const slide = exportOption(FACETED_LEGEND, CHART_SLIDE_TEXT_PX, 1920, 1080);
        expect(optionArray(slide, "grid")[0]?.height).toBe("70%");
        expect(optionEntry(optionArray(slide, "graphic"), 1, "graphic").bottom).toBe(legendBandPx(1, CHART_SLIDE_TEXT_PX));
        expect(optionAt(print, "legend").type).toBeUndefined();
    });

    it("draws a legend whose lines leave a panel under half its height in one line that scrolls", () => {
        const print = exportOption(CROWDED_LEGEND, CHART_PRINT_TEXT_PX, 336, 253);
        expect(print.legend).toEqual({ bottom: 0, type: "scroll" });
        const band = legendBandPx(1, CHART_PRINT_TEXT_PX);
        const room = 253 - band - Math.round(CHART_PRINT_TEXT_PX * 1.6);
        for (const grid of optionArray(print, "grid")) {
            // The panel of the page is 70 percent high, thus the export keeps 35 percent of the height at least.
            expect(Number.parseFloat(textOf(grid.height))).toBeGreaterThanOrEqual(35);
            expect(((Number.parseFloat(textOf(grid.top)) + Number.parseFloat(textOf(grid.height))) * 253) / 100).toBeCloseTo(room, 1);
        }
        expect(optionArray(print, "graphic").find((element) => element.bottom !== undefined)?.bottom).toBe(band);
        // The chart runtime draws the one line and the page count of the legend in the file.
        expect(PAGE_COUNT_TEXT.test(svgOf(CROWDED_LEGEND))).toBe(true);
        // The slide holds the twenty-eight names in lines that leave each panel its room, thus its legend wraps.
        expect(optionAt(exportOption(CROWDED_LEGEND, CHART_SLIDE_TEXT_PX, 1920, 1080), "legend").type).toBeUndefined();
    });

    it("drops the tooltip and the toolbox, stops the animation, and scales the name gap and the panel labels", () => {
        const slide = exportOption(vectorAt(5), CHART_SLIDE_TEXT_PX, 1920, 1080);
        expect(slide.animation).toBe(false);
        expect(optionArray(slide, "xAxis")[0]?.nameGap).toBe(68);
        const slideStyle = optionArray(slide, "graphic")[0]?.style;
        expect(optionOf(slideStyle).fontSize).toBe(CHART_SLIDE_TEXT_PX);
        const page = vectorAt(1);
        const print = exportOption(page, CHART_PRINT_TEXT_PX, 336, 253);
        expect(print.tooltip).toBeUndefined();
        expect(print.toolbox).toBeUndefined();
        // The input stays as it is, thus the page keeps its own option.
        expect(page.tooltip).toEqual({ trigger: "item" });
    });

    it("scales the offset of an axis with the text, thus a column of text keeps its room", () => {
        const scale = CHART_PRINT_TEXT_PX / CHART_PAGE_TEXT_PX;
        const [terms, estimates] = optionsOf(exportOption(vectorAt(7), CHART_PRINT_TEXT_PX, 336, 253).yAxis);
        if (terms === undefined || estimates === undefined) throw new Error("the option holds no axis pair");
        expect(terms.offset).toBeUndefined();
        expect(estimates.offset).toBe(120 * scale);
        expect(optionEntry(optionArray(exportOption(vectorAt(7), CHART_SLIDE_TEXT_PX, 1920, 1080), "yAxis"), 1, "y axis").offset).toBe(240);
        expect(optionEntry(optionArray(vectorAt(7), "yAxis"), 1, "y axis").offset).toBe(120);
    });

    it("holds the labels and the names of a short export above the band of a bottom legend", () => {
        const print = exportOption(vectorAt(2), CHART_PRINT_TEXT_PX, 336, 253);
        expect(print.grid).toEqual({
            top: "8%",
            bottom: "20%",
            outerBoundsMode: "auto",
            outerBounds: { left: 0, right: 0, top: 0, bottom: Math.round(CHART_PRINT_TEXT_PX * 2.5) },
        });
        // A hidden legend takes no band, and a facet keeps the boxes of its panels.
        expect(exportOption(vectorAt(3), CHART_PRINT_TEXT_PX, 336, 253).grid).toEqual({ top: "8%" });
        expect(Array.isArray(exportOption(vectorAt(5), CHART_PRINT_TEXT_PX, 336, 253).grid)).toBe(true);
    });
});

/** The inline option of one quick-path bar block over some rows. */
function barOption(encoding: NonNullable<ChartBlock["encoding"]>, rows: ChartRow[]): EchartOption {
    const block: ChartBlock = { kind: "chart", id: "b1", binding: { kind: "artifact-table", path: "t.csv", hash: "sha256:00" }, chartType: "bar", encoding };
    return deriveChart(block, rows, undefined)._unsafeUnwrap().option;
}

/**
 * The boxes of each bar with one fill, as `[left, top, right, bottom]`. The server render writes a bar as one
 * move and three relative lines.
 */
function boxesOf(svg: string, fill: string): Array<[number, number, number, number]> {
    const boxes: Array<[number, number, number, number]> = [];
    const number = "(-?[\\d.]+)";
    // oxlint-disable-next-line eslint-js/no-restricted-syntax -- the bar path grammar of one rectangle drawn as four line runs
    const bar = new RegExp(`<path d="M${number} ${number}l${number} ${number}l${number} ${number}l${number} ${number}Z"([^>]*)>`, "g");
    for (const match of svg.matchAll(bar)) {
        if (!match[9]?.includes(`fill="${fill}"`)) continue;
        let x = Number(match[1]);
        let y = Number(match[2]);
        const xs = [x];
        const ys = [y];
        for (const index of [3, 5, 7]) {
            x += Number(match[index]);
            y += Number(match[index + 1]);
            xs.push(x);
            ys.push(y);
        }
        boxes.push([Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)]);
    }
    return boxes;
}

function isDigitChar(char: string): boolean {
    return char >= "0" && char <= "9";
}

/** The vertical segments in the ink of the chart that a series draws, as `[x, top, bottom]`. The axis lines draw none. */
function verticalInk(svg: string): Array<[number, number, number]> {
    const segments: Array<[number, number, number]> = [];
    for (const match of svg.matchAll(LINE_PATH)) {
        if (!match[5]?.includes(`stroke="${CHART_INK}"`) || !match[5].includes("ecmeta_series_index") || match[1] !== match[3]) continue;
        segments.push([Number(match[1]), Math.min(Number(match[2]), Number(match[4])), Math.max(Number(match[2]), Number(match[4]))]);
    }
    return segments;
}

describe("the bar of an interval through the server render", () => {
    it("stands each bar on the category axis, with the height of its value", () => {
        const rows: ChartRow[] = [
            { arm: "a", mean: 40, lo: 38, hi: 42 },
            { arm: "b", mean: 30, lo: 27, hi: 33 },
        ];
        const svg = svgOf(barOption({ x: "arm", y: "mean", low: "lo", high: "hi" }, rows), "double");
        const bars = boxesOf(svg, CHART_PALETTE[0]);
        expect(bars.length).toBe(2);
        // The value axis holds zero, thus both bars share one base, and the heights keep the ratio of the values.
        expect(svg).toContain(">0</text>");
        expect(bars[0]?.[3]).toBeCloseTo(bars[1]?.[3] ?? Number.NaN, 0);
        const secondRise = (bars[1]?.[3] ?? 0) - (bars[1]?.[1] ?? 0);
        const firstRise = (bars[0]?.[3] ?? 0) - (bars[0]?.[1] ?? 0);
        expect(secondRise / firstRise).toBeCloseTo(0.75, 1);
    });

    it("draws the interval of each group over the center of its own bar", () => {
        const rows: ChartRow[] = [
            { arm: "a", dose: "low", mean: 4, lo: 3, hi: 5 },
            { arm: "a", dose: "high", mean: 6, lo: 5, hi: 7 },
            { arm: "b", dose: "low", mean: 3, lo: 2, hi: 4 },
            { arm: "b", dose: "high", mean: 5, lo: 4, hi: 6 },
        ];
        const svg = svgOf(barOption({ x: "arm", y: "mean", group: "dose", low: "lo", high: "hi" }, rows), "double");
        // The legend draws a filled square of the text size for each group, thus a bar is each wider box.
        const bars = [...boxesOf(svg, CHART_PALETTE[0]), ...boxesOf(svg, CHART_PALETTE[1])].filter((box) => box[2] - box[0] > CHART_PRINT_TEXT_PX + 1);
        const centers = bars.map((box) => (box[0] + box[2]) / 2);
        const whiskers = verticalInk(svg).filter((segment) => segment[2] - segment[1] > 5);
        expect(centers.length).toBe(4);
        expect(whiskers.length).toBe(4);
        for (const whisker of whiskers) {
            expect(Math.min(...centers.map((center) => Math.abs(center - whisker[0])))).toBeLessThan(0.6);
        }
    });

    it("stands the bar of each number-like category of a CSV on its own category, with its whisker over it", () => {
        const rows: ChartRow[] = [
            { cluster: "0", n: "4", lo: "3", hi: "5" },
            { cluster: "6", n: "6", lo: "5", hi: "7" },
            { cluster: "24", n: "5", lo: "4", hi: "6" },
        ];
        const svg = svgOf(barOption({ x: "cluster", y: "n", low: "lo", high: "hi" }, rows), "double");
        const centers = boxesOf(svg, CHART_PALETTE[0]).map((box) => (box[0] + box[2]) / 2);
        const whiskers = verticalInk(svg).filter((segment) => segment[2] - segment[1] > 5);
        expect(centers.length).toBe(3);
        expect(whiskers.length).toBe(3);
        for (const whisker of whiskers) {
            expect(Math.min(...centers.map((center) => Math.abs(center - whisker[0])))).toBeLessThan(0.6);
        }
    });
});

describe("the title of a category axis in an export", () => {
    it("draws the title of a horizontal bar clear of its longest term", () => {
        const term = "proteasomal ubiquitin-independent protein catabolic process (GO:0010499)";
        const rows: ChartRow[] = [
            { term, nes: 1.9 },
            { term: "cell-cell junction assembly (GO:0007043)", nes: -1.2 },
        ];
        const block: ChartBlock = {
            kind: "chart",
            id: "nes",
            binding: { kind: "artifact-table", path: "t.csv", hash: "sha256:00", columnLabels: { term: "GO biological process" } },
            chartType: "bar",
            orientation: "horizontal",
            encoding: { x: "term", y: "nes" },
        };
        const svg = svgOf(deriveChart(block, rows, undefined)._unsafeUnwrap().option, "double");
        // The title turns 90 degrees, thus its transform names its x as the fifth member of the matrix.
        const title = TITLE_MATRIX.exec(svg);
        // oxlint-disable-next-line eslint-js/no-restricted-syntax -- the end-anchored label line of one legend term
        const label = new RegExp(
            `text-anchor="end"[^>]*transform="translate\\((-?[\\d.]+) [^)]*\\)"[^>]*>${
                // oxlint-disable-next-line eslint-js/no-restricted-syntax -- the term escapes to a literal form inside the label line
                term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
            }<`,
        ).exec(svg);
        expect(title).not.toBeNull();
        expect(label).not.toBeNull();
        // The label ends at its anchor and runs left at half the text size for each character at least.
        const labelLeft = Number(label?.[1]) - term.length * CHART_PRINT_TEXT_PX * 0.45;
        expect(Number(title?.[1])).toBeLessThan(labelLeft);
    });
});

describe("the ids of the definitions", () => {
    it("keeps a category name that reads as a token, and renames the ids of the runtime alone", () => {
        const option = { ...GRADIENT_OPTION, xAxis: { type: "category", data: ["zr123-cls-1", "b", "c"] } };
        const svg = svgOf(option);
        expect(svg).toContain(">zr123-cls-1<");
        expect(svgOf(option)).toBe(svg);
    });
});

describe("the export option at a column width", () => {
    it("turns the category labels that do not fit the width of the export", () => {
        const names = ["Hypoxia", "Glycolysis", "Angiogenesis", "p53 pathway", "G2M checkpoint", "Apoptosis"];
        const option = { xAxis: { type: "category", data: names, axisLabel: { interval: 0 } }, yAxis: { type: "value" }, series: [] };
        const single = exportOption(option, CHART_PRINT_TEXT_PX, CHART_EXPORT_SIZES.single.widthPx, CHART_EXPORT_SIZES.single.heightPx);
        const slide = exportOption(option, CHART_SLIDE_TEXT_PX, CHART_EXPORT_SIZES.slide.widthPx, CHART_EXPORT_SIZES.slide.heightPx);
        expect(optionAt(optionAt(single, "xAxis"), "axisLabel").rotate).toBe(45);
        expect(optionAt(optionAt(slide, "xAxis"), "axisLabel").rotate).toBeUndefined();
        // An authored rotation stays.
        const turned = { ...option, xAxis: { ...option.xAxis, axisLabel: { interval: 0, rotate: 90 } } };
        expect(optionAt(optionAt(exportOption(turned, CHART_PRINT_TEXT_PX, 336, 253), "xAxis"), "axisLabel").rotate).toBe(90);
    });

    it("wraps the title of a color scale into its band, and keeps the two ends that the page prints", () => {
        const option = {
            xAxis: { type: "value" },
            yAxis: { type: "value" },
            visualMap: [
                { type: "continuous", min: 0.0001, max: 0.13, calculable: false, text: ["Adjusted p\n0.13", "1e-4"] },
                { type: "continuous", show: false, min: 1, max: 2 },
            ],
            series: [],
        };
        const maps = optionArray(exportOption(option, CHART_PRINT_TEXT_PX, 336, 253), "visualMap");
        const wrapped = maps[0];
        if (wrapped === undefined) throw new Error("the option holds no wrapped map");
        // A title wider than the scale band wraps at its spaces, and the upper end stays the last line.
        expect(wrapped).toMatchObject({ calculable: false, text: ["Adjusted\np\n0.13", "1e-4"] });
        // The scale starts at the top of the plot and stays short, thus its lower end never meets the x labels.
        expect(wrapped).toMatchObject({ top: "8%", itemHeight: 8 * CHART_PRINT_TEXT_PX });
        expect(maps[1]).toEqual(option.visualMap[1]);
    });

    it("contains the names of a grid that contains its labels, thus a name at the top edge draws whole", () => {
        const option = {
            grid: { containLabel: true, left: "10%" },
            xAxis: { type: "value" },
            yAxis: { type: "category", data: ["a"], name: "Biopsy" },
            series: [],
        };
        expect(exportOption(option, CHART_PRINT_TEXT_PX, 336, 253).grid).toEqual({
            containLabel: false,
            left: "10%",
            outerBoundsMode: "auto",
            outerBoundsContain: "all",
        });
    });

    it("keeps rotated category labels inside the canvas on a narrow vertical chart", () => {
        const names = ["Very_long_first_category_name_1", "Very_long_first_category_name_2", "Very_long_first_category_name_3"];
        const option = {
            grid: { top: "8%", bottom: "20%", left: "10%", right: "5%" },
            xAxis: { type: "category", data: names, axisLabel: { interval: 0 } },
            yAxis: { type: "value" },
            series: [{ type: "bar", data: [10, 5, 3] }],
        };
        const exported = exportOption(option, CHART_PAGE_TEXT_PX, 600, 400);
        expect(optionAt(exported, "grid").outerBoundsMode).toBe("same");
        const svg = renderChartSvg(echarts, option, { ...CHART_EXPORT_SIZES.single, widthPx: 600, heightPx: 400, textPx: CHART_PAGE_TEXT_PX })._unsafeUnwrap();
        const label = svg.split("<text").find((part) => part.includes("Very_long_first_category_name_1"));
        const anchorX = Number(label?.split("matrix(0.707,-0.707,0.707,0.707,")[1]?.split(",")[0]);
        expect(anchorX).toBeGreaterThan(175);

        const shortWithLegend = {
            ...option,
            legend: { bottom: 0, data: ["S1", "S2"] },
            series: [
                { type: "bar", name: "S1", data: [10, 5, 3] },
                { type: "bar", name: "S2", data: [4, 7, 2] },
            ],
        };
        const shortSvg = renderChartSvg(echarts, shortWithLegend, {
            ...CHART_EXPORT_SIZES.single,
            widthPx: 600,
            heightPx: 320,
            textPx: CHART_PAGE_TEXT_PX,
        })._unsafeUnwrap();
        const shortLabel = shortSvg.split("<text").find((part) => part.includes("Very_long_first_category_name_1"));
        const parts = shortLabel?.split("matrix(0.707,-0.707,0.707,0.707,")[1]?.split(")")[0]?.split(",");
        const anchorY = Number(parts?.[1]);
        const textWidth = echarts.format.getTextRect(names[0] ?? "", "12px Inter, Helvetica, Arial, sans-serif").width;
        expect(Number(parts?.[0]) - textWidth * 0.707).toBeGreaterThanOrEqual(0);
        expect(anchorY + textWidth * 0.707).toBeLessThan(300);

        const crowded = {
            ...option,
            legend: { bottom: 0, data: Array.from({ length: 40 }, (_, i) => `Series_name_${String(i)}`) },
        };
        const bounded = exportOption(crowded, CHART_PAGE_TEXT_PX, 336, 320);
        expect(optionAt(bounded, "legend").type).toBe("scroll");
        expect(optionAt(bounded, "grid").bottom).toBeLessThanOrEqual(160);
    });

    it("scales explicit axis label and name font sizes to the export text size", () => {
        const option = {
            xAxis: { type: "category", data: ["A"], axisLabel: { fontSize: 15 }, nameTextStyle: { fontSize: 15 } },
            yAxis: { type: "value", axisLabel: { fontSize: 15 }, nameTextStyle: { fontSize: 15 } },
            series: [],
        };
        const exported = exportOption(option, CHART_PRINT_TEXT_PX, 336, 253);
        const expected = (15 * CHART_PRINT_TEXT_PX) / CHART_PAGE_TEXT_PX;
        for (const axis of [optionAt(exported, "xAxis"), optionAt(exported, "yAxis")]) {
            expect(optionAt(axis, "axisLabel").fontSize).toBeCloseTo(expected, 5);
            expect(optionAt(axis, "nameTextStyle").fontSize).toBeCloseTo(expected, 5);
        }
    });
});

/**
 * The horizontal extent of each text element of an SVG whose text is one of `lines`, as `[left, right]`. The
 * width is the estimate of the export: each character takes 0.6 of the text size.
 */
function textExtents(svg: string, lines: readonly string[]): number[][] {
    const extents: number[][] = [];
    for (const match of svg.matchAll(TEXT_EXTENTS)) {
        if (match[4] === undefined || !lines.includes(match[4])) continue;
        const center = Number(match[2]) + Number(match[1] ?? 0);
        const half = (match[4].length * CHART_PRINT_TEXT_PX * 0.6) / 2;
        extents.push([center - half, center + half]);
    }
    return extents;
}

/** The right end of the rightmost x axis line of an SVG: the right edge of the plot. */
function plotRightEdge(svg: string): number {
    let edge = 0;
    for (const match of svg.matchAll(AXIS_PATH)) {
        if (match[2] === match[4]) edge = Math.max(edge, Number(match[3]));
    }
    return edge;
}

describe("the names of the rows of an export", () => {
    const named = (count: number) => Array.from({ length: count }, (_, at) => `N${String(at)}`);
    const rowsOf = (count: number, label: EchartOption = {}): EchartOption => ({
        yAxis: { type: "category", data: named(count), axisLabel: { interval: 0, ...label } },
    });
    const intervalAt = (option: EchartOption, heightPx: number): unknown =>
        optionAt(optionAt(exportOption(option, 12, 600, heightPx), "yAxis"), "axisLabel").interval;

    it("scenario: Names that cover each other", () => {
        // 0.8 of 1,480 px holds 75 lines of 15.6 px.
        expect(intervalAt(rowsOf(5_000), 1_480)).toBe(66);
        expect(intervalAt(rowsOf(151), 1_480)).toBe(2);
    });

    it("scenario: The first and the last name print", () => {
        const texts = svgOf({ ...rowsOf(5_000), xAxis: { type: "value" }, series: [] })
            .split("</text>")
            .map((part) => part.slice(part.lastIndexOf(">") + 1))
            .filter((text) => text.startsWith("N"));
        expect(texts.length).toBeGreaterThan(10);
        expect(texts.length).toBeLessThan(80);
        expect(texts).toContain("N0");
        expect(texts).toContain("N4999");
    });

    it("scenario: Names that a person can still read", () => {
        expect(intervalAt(rowsOf(150), 1_480)).toBe(0);
    });

    it("the text column of a forest plot prints the rows of the names", () => {
        const option = { yAxis: [rowsOf(3_000).yAxis, { type: "category", position: "right", data: named(3_000) }] };
        const [names, texts] = optionsOf(exportOption(option, 12, 600, 400).yAxis).map((axis) => optionAt(axis, "axisLabel").interval);
        expect(names).toBe(149);
        expect(texts).toBe(names);
    });

    it("a panel of a facet counts the lines of its own height", () => {
        const panel = { ...optionAt(rowsOf(100), "yAxis"), gridIndex: 1 };
        const option = { grid: [{ height: "80%" }, { height: "20%" }], yAxis: [panel] };
        expect(optionAt(optionEntry(optionArray(exportOption(option, 12, 600, 400), "yAxis"), 0, "y axis"), "axisLabel").interval).toBe(24);
    });

    it("an axis whose runtime hides the names, and an axis of values, stay", () => {
        expect(intervalAt(rowsOf(5_000, { hideOverlap: true }), 1_480)).toBe(0);
        const values = { yAxis: { type: "value" } };
        expect(exportOption(values, 12, 600, 400).yAxis).toEqual(values.yAxis);
    });

    it("scenario: The corners of a radar whose names cover each other", () => {
        const radarOf = (count: number) => ({ radar: { indicator: named(count).map((name) => ({ name, max: 1 })) } });
        const namesOf = (count: number): unknown[] =>
            optionsOf(optionAt(exportOption(radarOf(count), 12, 600, 400), "radar").indicator).flatMap(({ name }) => (name === "" ? [] : [name]));
        expect(namesOf(82)).toHaveLength(82);
        expect(namesOf(2_500)).toHaveLength(41);
        expect(namesOf(2_500).slice(0, 2)).toEqual(["N0", "N61"]);
    });
});

describe("the title of a color scale in the column export", () => {
    const TITLE = "Mito reads (%)";

    /** Check that each line of the title stays inside the canvas and at the right of the plot. */
    function expectClear(svg: string): void {
        const lines = svg.match(TEXT_CONTENT)?.map((text) => text.slice(1, -7)) ?? [];
        const titleLines = lines.filter((line) => TITLE.includes(line) && line.length > 1 && !isDigitChar(line.charAt(0)));
        expect(titleLines.join(" ")).toBe(TITLE);
        const edge = plotRightEdge(svg);
        expect(edge).toBeGreaterThan(0);
        for (const [left, right] of textExtents(svg, titleLines)) {
            expect(left).toBeGreaterThanOrEqual(edge);
            expect(right).toBeLessThanOrEqual(CHART_EXPORT_SIZES.single.widthPx);
        }
    }

    it("wraps a long title into the band of the scale, thus it never reaches the plot", () => {
        const option = {
            grid: { right: `${COLOR_SCALE_BAND_PCT}%` },
            xAxis: { type: "value" },
            yAxis: { type: "value" },
            visualMap: [
                {
                    type: "continuous",
                    seriesIndex: [0],
                    dimension: 2,
                    min: 4,
                    max: 9.9,
                    calculable: false,
                    orient: "vertical",
                    right: 0,
                    top: "middle",
                    text: [`${TITLE}\n9.9`, "4"],
                },
            ],
            series: [
                {
                    type: "scatter",
                    data: [
                        [30, 15, 4],
                        [55, 20, 9.9],
                    ],
                },
            ],
        };
        expectClear(svgOf(option));
        // The page keeps its title as it is.
        expect(option.visualMap[0]?.text).toEqual([`${TITLE}\n9.9`, "4"]);
    });

    it("keeps the title of a faceted scatter clear of its rightmost panel", () => {
        // Four panels of twelve libraries each, colored on one scale by the share of mitochondrial reads.
        const rows: ChartRow[] = [];
        for (const [b, batch] of ["Batch 1", "Batch 2", "Batch 3", "Batch 4"].entries()) {
            for (let index = 0; index < 12; index += 1) {
                const depth = 30 + (((b * 12 + index) * 7) % 25);
                rows.push({ batch, depth_m: depth, genes_k: 12 + depth * 0.12, mito_pct: 4 + ((index * 5 + b) % 60) / 10 });
            }
        }
        const block: ChartBlock = {
            kind: "chart",
            id: "batches",
            binding: { kind: "artifact-table", path: "libraries.csv", hash: "sha256:00", columnLabels: { mito_pct: TITLE } },
            chartType: "scatter",
            encoding: { x: "depth_m", y: "genes_k", color: "mito_pct", facet: "batch" },
        };
        const inline = deriveChart(block, rows, undefined)._unsafeUnwrap().option;
        expectClear(svgOf(inline));
    });
});

describe("the export of a faceted chart", () => {
    /** The inline option of one faceted bar over long category names. */
    function facetedBars(): EchartOption {
        const names = ["Oxidative phosphorylation", "Epithelial mesenchymal transition", "Unfolded protein response", "Interferon gamma response"];
        const rows: ChartRow[] = [];
        for (const panel of ["p1", "p2", "p3"]) for (const [index, name] of names.entries()) rows.push({ panel, k: name, v: index + 1 });
        const block: ChartBlock = {
            kind: "chart",
            id: "f1",
            binding: { kind: "artifact-table", path: "t.csv", hash: "sha256:00" },
            chartType: "bar",
            encoding: { x: "k", y: "v", facet: "panel" },
        };
        return deriveChart(block, rows, undefined)._unsafeUnwrap().option;
    }

    it("turns the category labels of each panel against the width of its own grid", () => {
        const exported = exportOption(facetedBars(), CHART_PRINT_TEXT_PX, CHART_EXPORT_SIZES.single.widthPx, CHART_EXPORT_SIZES.single.heightPx);
        const axes = optionArray(exported, "xAxis");
        expect(axes.length).toBe(3);
        for (const axis of axes) expect([45, 90]).toContain(Number(optionAt(axis, "axisLabel").rotate));
    });

    it("takes the room of the legend band from each row of panels, and each label moves with its row", () => {
        const rows: ChartRow[] = [];
        for (let panel = 1; panel <= 12; panel += 1) {
            for (const k of ["a", "b"]) for (const g of ["Treated", "Control"]) rows.push({ panel: `p${panel}`, k, g, v: panel });
        }
        const block: ChartBlock = {
            kind: "chart",
            id: "f3",
            binding: { kind: "artifact-table", path: "t.csv", hash: "sha256:00" },
            chartType: "stacked-bar",
            encoding: { x: "k", y: "v", group: "g", facet: "panel" },
        };
        const derived = deriveChart(block, rows, undefined)._unsafeUnwrap();
        const size = exportSizeFor(CHART_EXPORT_SIZES.single, derived.bodyPx);
        const page = derived.option;
        const exported = exportOption(page, CHART_PRINT_TEXT_PX, size.widthPx, size.heightPx);
        const percentOf = (value: unknown): number => Number.parseFloat(textOf(value));
        const heights = optionArray(exported, "grid").map((grid) => percentOf(grid.height));
        // Four rows of three panels share the room of the band, thus each panel keeps one height.
        expect(Math.max(...heights) - Math.min(...heights)).toBeLessThan(1e-3);
        expect(Math.min(...heights)).toBeGreaterThan(percentOf(optionArray(page, "grid")[0]?.height) * 0.5);
        // Each panel label keeps its gap over the top of its panel.
        const gap = (option: EchartOption, place: number): number =>
            percentOf(optionArray(option, "grid")[place]?.top) - percentOf(optionArray(option, "graphic")[place]?.top);
        for (let place = 0; place < 12; place += 1) expect(gap(exported, place)).toBeCloseTo(gap(page, place), 4);
    });

    it("keeps the value label of the tallest faceted bar inside its panel", () => {
        const rows: ChartRow[] = [];
        for (const panel of ["p1", "p2"]) for (const k of ["a", "b"]) rows.push({ panel, k, v: k === "a" ? 10 : 4 });
        const block: ChartBlock = {
            kind: "chart",
            id: "f2",
            binding: { kind: "artifact-table", path: "t.csv", hash: "sha256:00" },
            chartType: "bar",
            encoding: { x: "k", y: "v", facet: "panel" },
        };
        const svg = svgOf(deriveChart(block, rows, undefined)._unsafeUnwrap().option, "double");
        // The top of each panel is the upper end of its y axis line.
        const tops = [...svg.matchAll(AXIS_PATH)].filter((match) => match[1] === match[3]).map((match) => Math.min(Number(match[2]), Number(match[4])));
        const labels = [...svg.matchAll(PAINT_ORDER_LABEL)].map((match) => Number(match[3]) + Number(match[1]));
        expect(tops.length).toBeGreaterThan(0);
        expect(labels.length).toBe(2);
        for (const label of labels) expect(label).toBeGreaterThanOrEqual(Math.min(...tops));
    });
});

describe("the export bound of a violin", () => {
    /** The inline option of one violin over `count` categories of five values each. */
    function violins(count: number): EchartOption {
        const rows: ChartRow[] = [];
        for (let category = 0; category < count; category += 1) {
            for (let index = 0; index < 5; index += 1) rows.push({ k: `c${category}`, v: index + (category % 4) });
        }
        const block: ChartBlock = {
            kind: "chart",
            id: "v1",
            binding: { kind: "artifact-table", path: "t.csv", hash: "sha256:00" },
            chartType: "violin",
            encoding: { x: "k", y: "v" },
        };
        return deriveChart(block, rows, undefined)._unsafeUnwrap().option;
    }

    it("counts each vertex of an outline, thus 100 violins pass the crowd count", () => {
        // Each outline draws 128 vertices. The 100 slots stay far under the slot bound, thus the derivation keeps the chart.
        expect(plottedPoints(violins(100))).toBeGreaterThan(SCATTER_CROWD_ROWS);
        expect(plottedPoints(violins(10))).toBeLessThan(SCATTER_CROWD_ROWS);
    });
});
