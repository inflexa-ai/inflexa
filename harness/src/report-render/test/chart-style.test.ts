/** The dark style over the drawn SVG of each kind of drawn part: the axes, the marks, the custom series, and the texts of a figure. */

import { describe, expect, it } from "bun:test";
import * as echarts from "echarts";
import { parseHTML } from "linkedom";

import type { ChartBlock } from "../../contracts/report-blocks.js";
import { chartSvg } from "../block-picture.js";
import { drawableOption, formatChartTemplate } from "../chart-draw.js";
import { loadChartRuntime, renderChartSvg } from "../chart-export.js";
import { DEFAULT_CHART_OPTS, deriveChart, type EchartOption } from "../chart.js";
import { CHART_EXPORT_SIZES, CHART_FONT_STACK, CHART_INK, chartDocumentSize, chartPageSize, DARK_CHART_STYLE, ECHARTS_DARK_THEME_NAME } from "../design.js";
import { optionList, optionOf } from "./options.js";

type Row = Record<string, string | number>;
type Case = { readonly encoding: ChartBlock["encoding"]; readonly rows: Row[]; readonly more?: Partial<ChartBlock> };

const rowsOf = (count: number, rowAt: (index: number) => Row): Row[] => Array.from({ length: count }, (_, index) => rowAt(index));
const wave = (index: number): number => Math.round(Math.sin(index * 7) * 1000) / 1000;
const GROUPS = ["A", "B"];
const groupOf = (index: number): string => GROUPS[index % 2] ?? "";

const CASES: Partial<Record<NonNullable<ChartBlock["chartType"]>, Case>> = {
    bar: { encoding: { x: "k", y: "v", low: "low", high: "high" }, rows: rowsOf(3, (i) => ({ k: `k${String(i)}`, v: i + 2, low: i + 1, high: i + 3 })) },
    line: { encoding: { x: "x", y: "y", group: "g" }, rows: rowsOf(20, (i) => ({ x: i >> 1, y: wave(i), g: groupOf(i) })) },
    box: { encoding: { x: "g", y: "y" }, rows: rowsOf(40, (i) => ({ g: groupOf(i), y: wave(i) })) },
    violin: { encoding: { x: "g", y: "y" }, rows: rowsOf(40, (i) => ({ g: groupOf(i), y: wave(i) })) },
    heatmap: { encoding: { x: "a", y: "b", value: "v" }, rows: rowsOf(16, (i) => ({ a: `a${String(i % 4)}`, b: `b${String(i >> 2)}`, v: wave(i) })) },
    radar: { encoding: { x: "k", y: "v", group: "g" }, rows: rowsOf(8, (i) => ({ k: `k${String(i >> 1)}`, v: i + 1, g: groupOf(i) })) },
    pie: { encoding: { group: "k", value: "v" }, rows: rowsOf(3, (i) => ({ k: `k${String(i)}`, v: i + 1 })) },
    volcano: { encoding: { x: "fc", y: "p", label: "gene" }, rows: rowsOf(60, (i) => ({ fc: wave(i) * 4, p: 10 ** -(i % 9), gene: `g${String(i)}` })) },
    manhattan: {
        encoding: { x: "pos", y: "p", group: "chrom", label: "snp" },
        rows: rowsOf(60, (i) => ({ pos: 1 + i * 1e6, p: 10 ** -(i % 10), chrom: String(1 + Math.floor(i / 20)), snp: `rs${String(i)}` })),
    },
    embedding: { encoding: { x: "x", y: "y", group: "g" }, rows: rowsOf(80, (i) => ({ x: wave(i) + (i % 2) * 5, y: wave(i + 50), g: groupOf(i) })) },
    km: {
        encoding: { x: "t", y: "s", group: "g", risk: "n" },
        rows: rowsOf(12, (i) => ({ t: (i >> 1) * 10, s: 1 - (i >> 1) / 10, g: groupOf(i), n: 20 - i })),
    },
    forest: {
        encoding: { x: "hr", y: "term", low: "low", high: "high" },
        rows: rowsOf(4, (i) => ({ term: `t${String(i)}`, hr: i + 1, low: i + 0.5, high: i + 2 })),
    },
    upset: {
        encoding: { x: "id", group: "set" },
        rows: rowsOf(15, (i) => ({ id: `i${String(i % 5)}`, set: `S${String(i % 3)}` })),
    },
    oncoprint: {
        encoding: { x: "sample", y: "gene", value: "class" },
        rows: rowsOf(9, (i) => ({ sample: `s${String(i % 4)}`, gene: `g${String(i % 3)}`, class: i % 2 ? "Missense_Mutation" : "Nonsense_Mutation" })),
    },
    network: { encoding: { x: "s", y: "t", size: "n" }, rows: [{ s: "a", t: "x" }, { s: "b", t: "x" }, { s: "a", n: 2 }] }, // prettier-ignore
    chord: { encoding: { x: "s", y: "t" }, rows: [{ s: "a", t: "x" }, { s: "b", t: "x" }] }, // prettier-ignore
    waterfall: { encoding: { x: "id", y: "v" }, rows: rowsOf(8, (i) => ({ id: `p${String(i)}`, v: 60 - i * 20 })) },
    swimmer: {
        encoding: { y: "id", low: "from", high: "to", group: "g", censor: "on" },
        rows: rowsOf(8, (i) => ({ id: `p${String(i >> 1)}`, from: i, to: i % 2 ? "" : i + 4, g: groupOf(i), on: 1 })),
    },
    beeswarm: { encoding: { x: "v", y: "k", color: "c" }, rows: rowsOf(40, (i) => ({ v: wave(i), k: `k${String(i % 3)}`, c: i })) },
    sankey: { encoding: { x: "s", y: "t", value: "v" }, rows: [{ s: "a", t: "x", v: 3 }, { s: "b", t: "x", v: 2 }] }, // prettier-ignore
};

function derived(chartType: ChartBlock["chartType"], { encoding, rows, more }: Case): { option: EchartOption; bodyPx: number; widthPx?: number | undefined } {
    const block: ChartBlock = { kind: "chart", id: "c", binding: { kind: "artifact-table", path: "x.csv", hash: "sha256:aa" }, chartType, encoding, ...more };
    return deriveChart(block, rows, undefined, {}, DEFAULT_CHART_OPTS)._unsafeUnwrap();
}

/** The parts of an SVG that keep a color or a font of the light look. */
function lightParts(svg: string): string[] {
    const light = [`"${CHART_INK}"`, `:${CHART_INK}`, '"#ffffff"', '"#fff"', '"white"', '"rgb(255,255,255)"'];
    // oxlint-disable-next-line eslint-js/no-restricted-syntax -- each element of the SVG, as the chart runtime writes it
    const elements = svg.match(/<[a-z][^>]*>/g) ?? [];
    return elements.filter((part) => light.some((color) => part.includes(color)) || (part.includes(CHART_FONT_STACK) && !part.includes("Inter, ")));
}

describe("each chart type on the dark ground", () => {
    for (const [chartType, input] of Object.entries(CASES)) {
        it(`keeps no ink, no white fill, and no font of the light style in a ${chartType}`, () => {
            // SAFETY: the keys of `CASES` are chart types, and `Object.entries` widens each one to a string.
            // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- see the line above
            const { option, bodyPx, widthPx } = derived(chartType as ChartBlock["chartType"], input);
            const svg = renderChartSvg(echarts, option, { ...chartPageSize(bodyPx, widthPx), theme: ECHARTS_DARK_THEME_NAME })._unsafeUnwrap();
            expect(lightParts(svg)).toEqual([]);
            expect(svg).toContain("<path");
        });
    }
});

describe("the picture of a chart in the font of the page", () => {
    it("keeps the longest name of a horizontal bar inside the picture", async () => {
        const names = ["G2M checkpoint", "Hypoxia"];
        const rows = names.map((k, i) => ({ k, v: i + 1 }));
        const { option } = derived("bar", { encoding: { x: "k", y: "v" }, rows, more: { orientation: "horizontal" } });
        const svg = new TextDecoder().decode((await chartSvg({ type: "chart", option, heightPx: 400 }, chartDocumentSize(400)))._unsafeUnwrap());
        const label = [...parseHTML(svg).document.querySelectorAll("text")].find(({ textContent }) => textContent === names[0]);
        expect(label?.getAttribute("text-anchor")).toBe("end");
        // Inter gives the name a width of 72.6 px at the 9.33 px of the document, and Arial gives 67.4 px.
        expect(Number.parseFloat(label?.getAttribute("transform")?.slice("translate(".length) ?? "")).toBeGreaterThan(72.6);
    });
});

describe("the widths of the journal font", () => {
    it("stay as the runtime gives them, also for an emoji", async () => {
        const runtime = await loadChartRuntime();
        // The runtime counts one text size for each half of a character that it does not know.
        expect(runtime.format.getTextRect("\u{1F9EC}", "10px Helvetica, Arial, sans-serif").width).toBe(20);
    });
});

describe("the option of a style", () => {
    const option = {
        xAxis: { type: "category", data: [CHART_INK] },
        yAxis: { type: "value" },
        series: [{ type: "bar", name: CHART_INK, itemStyle: { color: CHART_INK }, data: [{ name: CHART_INK, value: 1 }] }],
    };

    it("keeps a name that reads as a color, and leaves the input as it is", () => {
        const before = structuredClone(option);
        const drawn = drawableOption(option, DARK_CHART_STYLE);
        const series = optionOf(optionList(drawn.series)[0]);
        expect(series).toMatchObject({ name: CHART_INK, itemStyle: { color: DARK_CHART_STYLE.ink }, data: [{ name: CHART_INK, value: 1 }] });
        expect(optionOf(drawn.xAxis).data).toEqual([CHART_INK]);
        expect(option).toEqual(before);
    });

    it("keeps the journal look in the figure file of a script", () => {
        const svg = renderChartSvg(echarts, option, CHART_EXPORT_SIZES.double)._unsafeUnwrap();
        expect(svg).toContain(`fill="${CHART_INK}"`);
        expect(svg).toContain(CHART_FONT_STACK);
        expect(svg).not.toContain("Inter");
    });

    it("keeps literal $& and template braces in tooltip and mark labels", () => {
        expect(formatChartTemplate("{b}<br/>{a}: {c}", { seriesName: "S$&1{b}", name: "A$&B", value: "$&<x>" }, true)).toBe(
            "A$&amp;B<br/>S$&amp;1{b}: $&amp;&lt;x&gt;",
        );
        expect(formatChartTemplate("{b}", { dataType: "edge", name: "0 > 1", data: { name: "Alpha > Beta" } }, true)).toBe("Alpha &gt; Beta");
        const graphDrawn = drawableOption(
            { series: [{ type: "graph", data: [], links: [{ source: 0, target: 1, name: "Alpha > Beta", tooltip: { formatter: "{b}" } }] }] },
            DARK_CHART_STYLE,
        );
        const linkTooltip = optionOf(optionOf(optionList(optionOf(optionList(graphDrawn.series)[0]).links)[0]).tooltip);
        expect(typeof linkTooltip.formatter).toBe("function");
        const svg = renderChartSvg(
            echarts,
            {
                xAxis: { type: "value" },
                yAxis: { type: "value" },
                series: [
                    {
                        type: "scatter",
                        name: "S$&1{b}",
                        markLine: { data: [{ yAxis: 1, label: { show: true, formatter: "cut $& {b}" } }] },
                        data: [[1, 1]],
                    },
                ],
            },
            CHART_EXPORT_SIZES.double,
        )._unsafeUnwrap();
        expect(svg).toContain("cut $&amp; {b}");
    });
});
