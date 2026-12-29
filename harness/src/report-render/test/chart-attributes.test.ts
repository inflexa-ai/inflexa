/** What an option can put into the SVG of a chart. */

import { describe, expect, it } from "bun:test";
import * as echarts from "echarts";

import { renderChartSvg } from "../chart-export.js";
import type { EchartOption } from "../chart.js";
import { chartPageSize } from "../design.js";

const VALUE = 'a "b" & <c>';
const ESCAPED = "a &quot;b&quot; &amp; &lt;c&gt;";

const svgOf = (option: EchartOption): string => renderChartSvg(echarts, { animation: false, ...option }, chartPageSize(400))._unsafeUnwrap();
const bar = (more: object): EchartOption => ({ xAxis: { type: "category", data: ["a"] }, yAxis: {}, series: [{ type: "bar", data: [1], ...more }] });
const picture = (style: object): EchartOption => ({ graphic: [{ type: "image", style }] });

describe("the attributes of a drawn chart", () => {
    it.each<[string, EchartOption]>([
        ["the address of a picture", picture({ image: VALUE, width: 1, height: 1 })],
        ["the address of a symbol", bar({ type: "scatter", symbol: `image://${VALUE}` })],
        ["the address of a pattern", bar({ itemStyle: { color: { type: "pattern", image: VALUE, imageWidth: 1, imageHeight: 1 } } })],
        ["a color", bar({ itemStyle: { color: VALUE } })],
        ["a color of a gradient", bar({ itemStyle: { color: { type: "linear", x: 0, y: 0, x2: 1, y2: 1, colorStops: [{ offset: 0, color: VALUE }] } } })],
        ["the ground", { ...bar({}), backgroundColor: VALUE }],
        ["the dashes of a line", { graphic: [{ type: "line", shape: { x2: 5 }, style: { stroke: "red", lineDash: [VALUE, 1] } }] }],
    ])("%s is escaped", (_name, option) => {
        const svg = svgOf(option);
        expect(svg).toContain(ESCAPED);
        expect(svg).not.toContain(VALUE);
    });

    it("a value that is a list is escaped too", () => {
        const svg = svgOf(picture({ image: ["a & <c>"], width: 1, height: 1 }));
        expect(svg).toContain("a &amp; &lt;c&gt;");
        expect(svg).not.toContain("<c>");
    });

    it("an absent value has no attribute", () => {
        expect(svgOf(picture({ image: "a" }))).toContain('<image href="a" opacity="1"');
    });

    it("a character that XML does not have gets a mark in its place", () => {
        const svg = svgOf({ ...bar({ label: { show: true, formatter: "a\u0001b\ud800c" } }), ...picture({ image: "d\u0002e", width: 1, height: 1 }) });
        expect(svg).toContain(">a\uFFFDb\uFFFDc</text>");
        expect(svg).toContain('href="d\uFFFDe"');
    });

    it("a text is escaped one time", () => {
        const svg = svgOf(bar({ label: { show: true, formatter: VALUE } }));
        expect(svg).toContain(`>${ESCAPED}</text>`);
    });
});

describe("the elements of a drawn chart", () => {
    it("a pattern has only the elements and the attributes that the runtime draws", () => {
        const svgElement = {
            tag: "g",
            attrs: { fill: "red", note: "x", "a b": "x", id: "x" },
            children: [
                { tag: "note", attrs: {}, text: "x" },
                { tag: "rect x", attrs: {} },
                { tag: "style", attrs: {}, text: "x" },
                { tag: "text", attrs: {}, text: "x" },
                { tag: "rect", attrs: { width: 2, height: 3, href: "x", style: "x" } },
                { tag: "polygon", attrs: { points: [1, 2, 3, 4] } },
            ],
        };
        const svg = svgOf({ ...bar({}), backgroundColor: { svgElement, svgWidth: 5, svgHeight: 5 } });
        expect(svg).toContain('<g fill="red">\n<rect width="2" height="3"></rect>\n<polygon points="1,2,3,4"></polygon>\n</g>');
    });

    it("a text that reads as a reference stays, and a reference to nothing draws nothing", () => {
        const svg = svgOf(bar({ itemStyle: { color: "url(#zr7-g-5)" }, label: { show: true, formatter: 'url(#zr7-g-5) id="zr7-g-5"' } }));
        expect(svg).toContain(">url(#zr7-g-5) id=&quot;zr7-g-5&quot;</text>");
        expect(svg.split("zr7-g-5")).toHaveLength(3);
        expect(svg).toContain('fill="none" ecmeta_series_index="0"');
    });

    it("the pattern of a decal stays", () => {
        const svg = svgOf(bar({ itemStyle: { decal: { symbol: "circle", dashArrayX: 6, dashArrayY: 6 } } }));
        expect(svg.split("<pattern ")[1]).toContain("<path ");
    });
});

describe("the styles of a drawn chart", () => {
    const fontOf = (fontFamily: unknown, more = {}) => svgOf(bar({ label: { show: true, fontSize: 20, fontFamily }, ...more }));

    it.each(["Inter;font-weight:bold", "Inter(", 'Inter"', "Inter/*", "Inter\\", "Inter\n}", ["Inter;font-weight:bold"]].map((font) => ({ font })))(
        "$font is no font",
        ({ font }) => {
            expect(fontOf(font)).toContain('style="font-size:20px;font-family:sans-serif;"');
        },
    );

    it("a text that is no font stays out of an animated label too", () => {
        expect(fontOf("Inter;font-weight:bold", { animation: true })).toContain('style="font-size:20px;font-family:sans-serif;"');
    });

    it("a font keeps its names", () => {
        expect(fontOf("'Open Sans', \"微软雅黑\", sans-serif")).toContain(
            "style=\"font-size:20px;font-family:'Open Sans', &quot;微软雅黑&quot;, sans-serif;\"",
        );
    });

    it("a still chart has no rule for a pointer and no animation", () => {
        const still = svgOf(bar({}));
        expect(still).not.toContain("<style");
        expect(svgOf(bar({ animation: true, emphasis: { itemStyle: { color: "blue" } } }))).toBe(still);
    });
});
