/** A large matrix as one image: each cell has the color and the place that the chart runtime gives it as an element. */

import { describe, expect, it } from "bun:test";
import { Resvg } from "@resvg/resvg-wasm";
import * as echarts from "echarts";

import { svgPng } from "../../lib/svg-png.js";
import { resolveReportAssetFromInstallation } from "../asset-lookup.js";
import { PICTURE_WASM_ASSET } from "../assets.js";
import { renderChartSvg } from "../chart-export.js";
import { CHART_RENDERERS } from "../chart-renderers.js";
import type { EchartOption } from "../chart.js";
import { chartPageSize } from "../design.js";
import { matrixImages, matrixSize } from "../matrix-image.js";
import { seriesOf } from "./options.js";

const COLUMNS = 4;
const ROWS = 5;
const names = (count: number): string[] => Array.from({ length: count }, (_, i) => String(i));

/** A small matrix with one empty cell, in the form of the heatmap figure. */
function matrix(gap = 0): EchartOption {
    const data = names(COLUMNS).flatMap((x) => names(ROWS).map((y) => [Number(x), Number(y), x === "1" && y === "2" ? null : Number(x) * 7 - Number(y) * 3]));
    const axis = { type: "category", axisLine: { show: false }, axisTick: { show: false }, axisLabel: { show: false } };
    return {
        xAxis: { ...axis, data: names(COLUMNS) },
        yAxis: { ...axis, data: names(ROWS), inverse: true },
        visualMap: { type: "continuous", show: false, min: -12, max: 21, inRange: { color: ["#2166ac", "#f7f7f7", "#b2182b"] } },
        grid: { left: 0, right: 0, top: 0, bottom: 0 },
        series: [{ type: "heatmap", data, itemStyle: { borderWidth: gap } }],
    };
}

const size = chartPageSize(400);

/** The red, green, blue, and alpha of each pixel. */
async function pixelsOf(option: EchartOption): Promise<Uint8Array> {
    const svg = renderChartSvg(echarts, option, size)._unsafeUnwrap();
    // The first picture of a process starts the engine.
    await svgPng({
        svg: new TextEncoder().encode("<svg/>"),
        widthPx: 1,
        wasm: resolveReportAssetFromInstallation(PICTURE_WASM_ASSET.specifier),
        fonts: [],
    });
    return new Resvg(svg, { fitTo: { mode: "width", value: size.widthPx } }).render().pixels;
}

describe("a large matrix as one image", () => {
    it("draws the picture that its cells draw as elements", async () => {
        const [cells, image] = [matrix(), matrixImages(echarts, matrix(), 1)];
        expect(seriesOf(image).map(({ type }) => type)).toEqual(["custom"]);

        const [a, b] = [await pixelsOf(cells), await pixelsOf(image)];
        expect(a.length).toBe(b.length);
        // The middle of each cell. An edge can lie on a part of a pixel.
        const [width, height] = [size.widthPx, a.length / 4 / size.widthPx];
        for (let y = 0; y < ROWS; y += 1) {
            for (let x = 0; x < COLUMNS; x += 1) {
                const at = 4 * (Math.floor(((y + 0.5) * height) / ROWS) * width + Math.floor(((x + 0.5) * width) / COLUMNS));
                for (let channel = 0; channel < 4; channel += 1) expect(Math.abs((a[at + channel] ?? -9) - (b[at + channel] ?? 9))).toBeLessThanOrEqual(2);
            }
        }
    });

    it.each([
        [3_000, 2],
        [2, 5_000],
        [1, 16_000],
    ])("keeps each cell of a matrix of %d columns and %d rows, in a bounded image", (columns, rows) => {
        const option = {
            xAxis: { type: "category", data: names(columns) },
            yAxis: { type: "category", data: names(rows), inverse: true },
            visualMap: { min: 0, max: 1, inRange: { color: ["#000000", "#ffffff"] } },
            series: [{ type: "heatmap", data: Array.from({ length: columns * rows }, (_, i) => [i % columns, Math.floor(i / columns), i % 2]) }],
        };
        const drawn = seriesOf(matrixImages(echarts, option, 1))[0];
        const { width, height } = matrixSize(columns, rows) ?? { width: 0, height: 0 };

        expect(drawn?.type).toBe("custom");
        expect([width % columns, height % rows]).toEqual([0, 0]);
        expect(width * height).toBeGreaterThan(0);
        expect(width * height).toBeLessThanOrEqual(12_000_000);
    });

    it("leaves a matrix with a side that no image has", () => {
        expect(matrixSize(1, 16_001)).toBeUndefined();
        expect(matrixSize(16_001, 1)).toBeUndefined();
    });

    it("is no renderer that an option can name", () => {
        expect(CHART_RENDERERS.map(({ name }) => name).filter((name) => name.includes("matrix"))).toEqual([]);
    });

    it("leaves a matrix with fewer cells as it is", () => {
        const option = matrix();
        expect(matrixImages(echarts, option, COLUMNS * ROWS)).toBe(option);
    });
});
