// oxlint-disable-next-line eslint-js/no-restricted-syntax -- the straight stem segment that one series draws, with its attribute tail
const STEM_PATH = /<path d="M([\d.-]+) ([\d.-]+)L([\d.-]+) ([\d.-]+)"([^>]*)>/g;
// oxlint-disable-next-line eslint-js/no-restricted-syntax -- the polygon that the highlight fill draws, read for its points
const MAGENTA_POLYGON = /<polygon points="([^"]*)"[^>]*fill="#ff00ff"/;

import { describe, expect, it } from "bun:test";
import * as echarts from "echarts";

import { optionList, optionNumber, optionOf, optionPair } from "./options.js";
import { registerChartParts } from "../chart-draw.js";
import { CHART_INK, GUIDE_LINE_COLOR } from "../design.js";

import {
    CELL_GAP_PX,
    CELL_GLYPH_SHARE,
    cellGlyphRenderer,
    INTERVAL_ARROW_PX,
    INTERVAL_CAP_PX,
    intervalRenderer,
    outlineRenderer,
    STEM_HEAD_RADIUS_PX,
    stemRenderer,
    VIOLIN_GRID_POINTS,
    type RenderApi,
    type RenderedElement,
} from "../chart-renderers.js";

/** The band of one category under the stub: 20 pixels along x and 16 pixels along y. */
const BAND_X = 20;
const BAND_Y = 16;

/** The color that the stub gives for the visual color of a series. */
const SERIES_COLOR = "#0072b2";

/**
 * The stub of the chart runtime for one item.
 *
 * The coordinate map is the identity, thus an element position reads as the data value that made it. The
 * size gives one fixed band on each axis, thus an offset reads as a known count of pixels.
 */
function stubApi(item: readonly number[]): RenderApi {
    return {
        value: (dimension) => item[dimension] ?? Number.NaN,
        coord: (point) => [point[0] ?? Number.NaN, point[1] ?? Number.NaN],
        size: () => [BAND_X, BAND_Y],
        visual: () => SERIES_COLOR,
    };
}

function childAt(element: PageElement, index: number): PageElement {
    const child = (element.children ?? [])[index];
    if (child === undefined) throw new Error(`the element drew no child at ${index}`);
    return child;
}

/** One outline item: the category, the extent, the offset, and 64 pairs of a half-width and a grid value. */
function outlineItem(category: number, offset: number): number[] {
    const item = [category, 0, 63, offset];
    for (let index = 0; index < VIOLIN_GRID_POINTS; index += 1) {
        // A tent shape: the half-width peaks at the middle of the grid.
        item.push(Number((0.4 * (1 - Math.abs(index - 31.5) / 31.5)).toFixed(4)), index);
    }
    return item;
}

/** The parameters of an oncoprint series: the color of each class, and the ground of each cell. */
const COLORS = ["#009e73", "#d55e00"];
const GLYPH_PARAMS = { itemPayload: { colors: COLORS, ground: "#e0e0e0" } };

/** One rendered element that a page renderer built: the members the tests read, and the children one level down. */
type PageElement = {
    type: RenderedElement["type"];
    shape?: Record<string, unknown>;
    style?: Record<string, unknown>;
    children?: PageElement[];
};

/** The four edges that the shape of one glyph child carries, as numbers. */
function rectShape(element: PageElement, place: number): { x: number; y: number; width: number; height: number } {
    const shape = optionOf(childAt(element, place).shape);
    return { x: optionNumber(shape.x), y: optionNumber(shape.y), width: optionNumber(shape.width), height: optionNumber(shape.height) };
}

describe("the named renderers", () => {
    it("draws an error bar as one line between the bounds and two caps", () => {
        const element = intervalRenderer({}, stubApi([2, 5, 4, 7, 1, 0, 0]));
        expect(element).toEqual({
            type: "group",
            children: [
                { type: "line", shape: { x1: 2, y1: 4, x2: 2, y2: 7 }, style: { stroke: CHART_INK, lineWidth: 1.5 } },
                { type: "line", shape: { x1: 2 - INTERVAL_CAP_PX, y1: 4, x2: 2 + INTERVAL_CAP_PX, y2: 4 }, style: { stroke: CHART_INK, lineWidth: 1.5 } },
                { type: "line", shape: { x1: 2 - INTERVAL_CAP_PX, y1: 7, x2: 2 + INTERVAL_CAP_PX, y2: 7 }, style: { stroke: CHART_INK, lineWidth: 1.5 } },
            ],
        });
    });

    it("shifts an interval along x by its offset of the y band", () => {
        const element = intervalRenderer({}, stubApi([1.5, 3, 0.8, 2.2, 0, 0.2, 0]));
        const line = childAt(element, 0);
        // The offset is a fraction of one band, thus 0.2 of a band of 16 pixels moves the line 3.2 pixels.
        expect(line.shape).toEqual({ x1: 0.8, y1: 3 + 0.2 * BAND_Y, x2: 2.2, y2: 3 + 0.2 * BAND_Y });
    });

    it("draws an arrow in place of the cap at each clipped end of an interval", () => {
        // The low end is clipped and the high end is not.
        const element = intervalRenderer({}, stubApi([1.5, 3, 0.8, 2.2, 0, 0, 0, 1]));
        const line = childAt(element, 0);
        const ends = (element.children ?? []).slice(1);
        expect(line.shape).toEqual({ x1: 0.8, y1: 3, x2: 2.2, y2: 3 });
        // The two strokes of the arrow meet at the low end and open toward the high end.
        expect(ends.map((end) => end.shape)).toEqual([
            { x1: 0.8 + INTERVAL_ARROW_PX, y1: 3 - INTERVAL_CAP_PX, x2: 0.8, y2: 3 },
            { x1: 0.8 + INTERVAL_ARROW_PX, y1: 3 + INTERVAL_CAP_PX, x2: 0.8, y2: 3 },
            { x1: 2.2, y1: 3 - INTERVAL_CAP_PX, x2: 2.2, y2: 3 + INTERVAL_CAP_PX },
        ]);
    });

    it("draws the inner mark of a violin as a line and one point at the median, with no cap", () => {
        const element = intervalRenderer({}, stubApi([0, 10, 8, 12, 1, -0.2, 1]));
        const children = element.children ?? [];
        expect(children.map((child) => child.type)).toEqual(["line", "circle"]);
        const mark = children[1];
        if (mark === undefined) throw new Error("the violin drew no median mark");
        expect(mark.shape).toMatchObject({ cx: -0.2 * BAND_X, cy: 10 });
    });

    it("draws an outline as one closed polygon, symmetric about its center", () => {
        const element = outlineRenderer({}, stubApi(outlineItem(3, -0.2)));
        expect(element.type).toBe("polygon");
        const points = optionList(optionOf(element.shape).points).map((point) => optionPair(point));
        expect(points.length).toBe(2 * VIOLIN_GRID_POINTS);
        const center = 3 - 0.2 * BAND_X;
        // The right side runs up the grid and the left side runs down it, thus the two mirror each other.
        for (let index = 0; index < VIOLIN_GRID_POINTS; index += 1) {
            const right = points[index];
            const left = points[points.length - 1 - index];
            if (right === undefined || left === undefined) throw new Error("the outline drew fewer points than the grid");
            expect(right[1]).toBe(left[1]);
            expect(right[0] - center).toBeCloseTo(center - left[0], 10);
        }
        expect(element.style).toMatchObject({ fill: SERIES_COLOR });
    });

    it("draws a cell with no alteration as the gray ground alone, one gap inside its band", () => {
        const element = cellGlyphRenderer(GLYPH_PARAMS, stubApi([0, 0, -1]));
        expect(element.type).toBe("group");
        const children = element.children ?? [];
        expect(children.length).toBe(1);
        const width = BAND_X - CELL_GAP_PX;
        const height = BAND_Y - CELL_GAP_PX;
        expect(children[0]).toEqual({ type: "rect", shape: { x: -width / 2, y: -height / 2, width, height }, style: { fill: "#e0e0e0" } });
    });

    it("draws an altered cell as the ground and one glyph in the color of its class, centered in the cell", () => {
        const element = cellGlyphRenderer(GLYPH_PARAMS, stubApi([7, 2, 1]));
        const children = element.children ?? [];
        expect(children.map((child) => child.style?.fill)).toEqual(["#e0e0e0", "#d55e00"]);
        const ground = rectShape(element, 0);
        const glyph = rectShape(element, 1);
        // The glyph spans the width of the ground and a share of its height, thus the gray shows above and below it.
        expect(glyph.width).toBe(ground.width);
        expect(glyph.height).toBeCloseTo(ground.height * CELL_GLYPH_SHARE, 10);
        expect(glyph.y + glyph.height / 2).toBeCloseTo(2, 10);
        expect(glyph.x + glyph.width / 2).toBeCloseTo(7, 10);
    });

    it("draws two types over each other in the place of one glyph, the first one at the top", () => {
        const one = rectShape(cellGlyphRenderer(GLYPH_PARAMS, stubApi([7, 2, 1])), 1);
        const pair = cellGlyphRenderer(GLYPH_PARAMS, stubApi([7, 2, 1, 0]));
        expect(pair.children?.map((child) => child.style?.fill)).toEqual(["#e0e0e0", COLORS[1], COLORS[0]]);
        expect(rectShape(pair, 1)).toEqual({ ...one, height: one.height / 2 });
        expect(rectShape(pair, 2)).toEqual({ ...one, y: one.y + one.height / 2, height: one.height / 2 });
        expect(cellGlyphRenderer(GLYPH_PARAMS, stubApi([7, 2, -1, 0])).children).toHaveLength(1);
        // An option can come from outside, and a conversion of a deep color would run again for each cell.
        const converted = {
            toString: (): string => {
                throw new Error("the renderer converted a value");
            },
        };
        expect(cellGlyphRenderer({ itemPayload: { colors: [converted, converted], ground: "#e0e0e0" } }, stubApi([7, 2, 0, 1])).children).toHaveLength(1);
    });

    it("draws the two types of a cell in the chart runtime, also when the first cell has one value less", () => {
        const svg = ssrSvg({
            xAxis: { type: "category", data: ["a", "b", "c"], show: false },
            yAxis: { type: "category", data: ["g"], show: false },
            series: [
                {
                    type: "custom",
                    renderItem: "cell-glyph",
                    ...GLYPH_PARAMS,
                    dimensions: ["sample", "gene", "class", "second class"],
                    encode: { x: 0, y: 1 },
                    data: [
                        [0, 0, -1],
                        [1, 0, 0, 1],
                        [2, 0, 0],
                    ],
                },
            ],
        });
        expect(COLORS.map((color) => svg.split(color).length - 1)).toEqual([2, 1]);
    });

    it("draws a stem from zero to the count and one head at the count, in the color of the series", () => {
        const element = stemRenderer({}, stubApi([882, 27]));
        const children = element.children ?? [];
        expect(children.map((child) => child.type)).toEqual(["line", "circle"]);
        expect(childAt(element, 0).shape).toEqual({ x1: 882, y1: 0, x2: 882, y2: 27 });
        expect(childAt(element, 1).shape).toEqual({ cx: 882, cy: 27, r: STEM_HEAD_RADIUS_PX });
        expect(childAt(element, 1).style).toMatchObject({ fill: SERIES_COLOR });
    });

    it.each([
        ["goes through the plot from its top", 40, [10, 30], []],
        ["ends in the plot", 20, [10, 20], [20]],
        ["ends before the plot", 5, undefined, []],
    ] as const)("a stem that %s draws only its part in the plot", (_name, count, line, heads) => {
        const element = stemRenderer({ plot: { left: 0, right: 100, top: 10, bottom: 30 } }, stubApi([50, count]));
        const shapes = (type: string) => (element.children ?? []).flatMap((child) => (child.type === type ? [child.shape] : []));

        expect(shapes("line")).toMatchObject(line === undefined ? [] : [{ y1: line[0], y2: line[1] }]);
        expect(shapes("circle")).toMatchObject(heads.map((cy) => ({ cy })));
    });
});

/**
 * Render one option through the server path of the chart runtime, and give the SVG text. The option names
 * each renderer as a string, and the runtime finds the function in its registry.
 */
function ssrSvg(option: Record<string, unknown>): string {
    registerChartParts(echarts);
    const chart = echarts.init(null, null, { renderer: "svg", ssr: true, width: 400, height: 300 });
    try {
        chart.setOption({ animation: false, ...option });
        return chart.renderToSVGString();
    } finally {
        chart.dispose();
    }
}

/** The straight segments of each path whose stroke is the given color, as `[x1, y1, x2, y2]`. */
function segmentsOf(svg: string, stroke: string): Array<[number, number, number, number]> {
    const segments: Array<[number, number, number, number]> = [];
    for (const match of svg.matchAll(STEM_PATH)) {
        if ((match[5] ?? "").includes(`stroke="${stroke}"`)) {
            segments.push([Number(match[1]), Number(match[2]), Number(match[3]), Number(match[4])]);
        }
    }
    return segments;
}

describe("the named renderers through the server render", () => {
    const INK = "#ff00ff";

    it("draws an interval over its bar, and the value axis covers the upper bound", () => {
        const svg = ssrSvg({
            xAxis: { type: "category", data: ["a", "b"] },
            yAxis: { type: "value" },
            series: [
                { type: "bar", name: "mean", data: [4, 6] },
                // The upper bound of the second bar passes every bar, thus only the custom extent can reach it.
                {
                    type: "custom",
                    name: "mean",
                    renderItem: "interval",
                    encode: { x: 0, y: [1, 2, 3] },
                    data: [
                        [0, 4, 3, 5, 1, 0, 0],
                        [1, 6, 5, 11, 1, 0, 0],
                    ],
                },
            ],
            // The stroke of the test marks the interval paths apart from the axis paths.
            color: [INK],
        });
        // The axis names each tick as text. The axis must reach the bound of 11, thus a tick at 12 is present.
        expect(svg).toContain(">12</text>");
        const verticals = segmentsOf(svg, CHART_INK).filter((segment) => segment[0] === segment[2]);
        expect(verticals.length).toBe(2);
        // Each vertical line sits at the center of its category band.
        const [first, second] = verticals;
        if (first === undefined || second === undefined) throw new Error("the interval drew fewer than two verticals");
        expect(second[0] - first[0]).toBeGreaterThan(100);
        // The cap of the upper bound sits inside the plot, thus below the top edge of the canvas.
        expect(Math.min(second[1], second[3])).toBeGreaterThan(0);
    });

    it("draws a violin outline as one closed polygon around the center of its band", () => {
        const item = outlineItem(0, 0);
        const svg = ssrSvg({
            xAxis: { type: "category", data: ["a", "b"] },
            yAxis: { type: "value" },
            series: [{ type: "custom", name: "density", renderItem: "outline", encode: { x: 0, y: [1, 2] }, data: [item] }],
            color: [INK],
        });
        const match = MAGENTA_POLYGON.exec(svg);
        expect(match).not.toBeNull();
        const numbers = (match?.[1] ?? "").split(" ").map(Number);
        const xs = numbers.filter((_value, index) => index % 2 === 0);
        // The band of the first of two categories spans the left half of the plot. The widest points of the
        // tent sit at the same distance on each side of the band center.
        const center = (Math.min(...xs) + Math.max(...xs)) / 2;
        expect(xs.length).toBe(2 * VIOLIN_GRID_POINTS);
        expect(center).toBeLessThan(200);
        expect(Math.max(...xs) - center).toBeCloseTo(center - Math.min(...xs), 1);
    });

    it("draws the ground of each cell and one glyph for an altered cell through the registry", () => {
        const svg = ssrSvg({
            xAxis: { type: "category", data: ["s1", "s2"] },
            yAxis: { type: "category", data: ["TP53", "FLT3"] },
            series: [
                {
                    type: "custom",
                    renderItem: "cell-glyph",
                    encode: { x: 0, y: 1 },
                    itemPayload: { colors: [INK], ground: "#e0e0e0" },
                    data: [
                        [0, 0, 0],
                        [1, 0, -1],
                        [0, 1, -1],
                        [1, 1, -1],
                    ],
                },
            ],
        });
        expect(svg.split('fill="#e0e0e0"').length - 1).toBe(4);
        expect(svg.split('fill="#ff00ff"').length - 1).toBe(1);
    });

    it("draws each stem from the axis floor to its head through the registry", () => {
        const svg = ssrSvg({
            xAxis: { type: "value", min: 0, max: 900 },
            yAxis: { type: "value", min: 0 },
            series: [
                {
                    type: "custom",
                    renderItem: "stem",
                    encode: { x: 0, y: 1 },
                    data: [
                        [882, 27],
                        [315, 1],
                    ],
                },
            ],
            color: [INK],
        });
        const stems = segmentsOf(svg, GUIDE_LINE_COLOR).filter((segment) => segment[0] === segment[2]);
        expect(stems.length).toBe(2);
        // Each stem starts at the floor of the plot, thus both share their lower end.
        const [firstStem, secondStem] = stems;
        if (firstStem === undefined || secondStem === undefined) throw new Error("the stems did not draw");
        expect(Math.max(firstStem[1], firstStem[3])).toBe(Math.max(secondStem[1], secondStem[3]));
        expect(svg.split('fill="#ff00ff"').length - 1).toBe(2);
    });
});
