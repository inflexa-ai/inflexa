/** A large heatmap as one image in the picture of a chart. An element for each cell takes the memory of the draw, and 1 MB of markup holds only some thousand. */

import { crc32, deflateSync } from "node:zlib";

import type { CustomSeriesRenderItemAPI } from "echarts";

import { isUnknownArray } from "../lib/unknown-array.js";
import { parseUnknownRecord } from "../lib/unknown-containers.js";
import type { ChartRuntime } from "./chart-export.js";
import { rendererApi } from "./chart-draw.js";
import type { RenderedElement } from "./chart-renderers.js";
import type { EchartOption } from "./chart.js";
import { imageDataUrl } from "./figure-image.js";

/** The most cells that draw as elements: about 130 bytes of markup for each one, in the 1 MB of a card. */
const MOST_CELL_ELEMENTS = 7_000;

/** The size that the image has where it can: about two pixels for each one of the largest matrix, thus a reader that smooths an image blurs no cell. */
const IMAGE_WIDTH = 1_720;
const IMAGE_HEIGHT = 2_960;
const MOST_PIXELS = 12_000_000;
/** The longest side of an image that each browser draws. */
export const MOST_SIDE = 16_000;

/** The place of a cell with no value in the palette. The places before it hold the colors of the scale. */
const EMPTY = 255;

/** The option with the cells of each large heatmap as one image. The names, the scale, and the strips stay as they are. */
export function matrixImages(echarts: ChartRuntime, option: EchartOption, most = MOST_CELL_ELEMENTS): EchartOption {
    const { series } = option;
    if (!isUnknownArray(series)) return option;
    const drawn = series.map((entry, place) => {
        const fields = parseUnknownRecord(entry);
        if (fields?.type !== "heatmap" || !isUnknownArray(fields.data) || fields.data.length <= most) return entry;
        const columns = categoryCount(option.xAxis, fields.xAxisIndex);
        const rows = categoryCount(option.yAxis, fields.yAxisIndex);
        const scale = scaleOf(option.visualMap, place);
        const size = matrixSize(columns, rows);
        if (size === undefined || scale === undefined) return entry;
        const cells = new Uint8Array(columns * rows).fill(EMPTY);
        for (const item of fields.data) {
            if (!isUnknownArray(item)) continue;
            const [x, y, value] = item;
            if (typeof x !== "number" || typeof y !== "number" || typeof value !== "number") continue;
            const share = scale.max === scale.min ? 0.5 : (value - scale.min) / (scale.max - scale.min);
            cells[y * columns + x] = Math.round(Math.min(1, Math.max(0, share)) * (EMPTY - 1));
        }
        const { data: _cells, itemStyle: _gap, ...rest } = fields;
        const image = imageDataUrl("image/png", matrixPng(cells, columns, rows, size, paletteOf(echarts, scale.colors)));
        return {
            ...rest,
            type: "custom",
            // A function and no registered name: only this module draws a matrix as an image.
            renderItem: (_params: unknown, api: CustomSeriesRenderItemAPI) => matrixElement(api, image, size, columns, rows),
            silent: true,
            data: [[0, 0]],
        };
    });
    return drawn.every((entry, place) => entry === series[place]) ? option : { ...option, series: drawn };
}

type ImageSize = { readonly width: number; readonly height: number };

/** The size of the image of a matrix, with the same count of pixels for each cell, or `undefined` when no image holds each cell. */
export function matrixSize(columns: number, rows: number): ImageSize | undefined {
    if (columns === 0 || rows === 0 || columns > MOST_SIDE || rows > MOST_SIDE || columns * rows > MOST_PIXELS) return undefined;
    const height = rows * Math.ceil(IMAGE_HEIGHT / rows);
    const width = columns * Math.max(1, Math.min(Math.ceil(IMAGE_WIDTH / columns), Math.floor(MOST_PIXELS / (columns * height))));
    return width * height <= MOST_PIXELS ? { width, height } : { width: columns, height: rows };
}

/** The image over the cells. It keeps its own size and takes a scale, because an SVG keeps the shape of an image that gets another width and height. */
function matrixElement(runtime: CustomSeriesRenderItemAPI, image: string, { width, height }: ImageSize, columns: number, rows: number): RenderedElement {
    const api = rendererApi(runtime);
    const [first, last, band] = [api.coord([0, 0]), api.coord([columns - 1, rows - 1]), api.size([1, 1])];
    // An axis can go down or up, thus the first row can be at the top or at the bottom.
    const [across, down] = [last[0] < first[0] ? -band[0] : band[0], last[1] < first[1] ? -band[1] : band[1]];
    return {
        type: "image",
        x: first[0] - across / 2,
        y: first[1] - down / 2,
        scaleX: (last[0] - first[0] + across) / width,
        scaleY: (last[1] - first[1] + down) / height,
        style: { image, x: 0, y: 0, width, height },
    };
}

function categoryCount(axes: unknown, index: unknown): number {
    const axis = parseUnknownRecord(isUnknownArray(axes) ? axes[typeof index === "number" ? index : 0] : axes);
    return isUnknownArray(axis?.data) ? axis.data.length : 0;
}

type Scale = { readonly min: number; readonly max: number; readonly colors: string[] };

/** The scale of the colors of one series. */
function scaleOf(maps: unknown, series: number): Scale | undefined {
    for (const entry of isUnknownArray(maps) ? maps : [maps]) {
        const map = parseUnknownRecord(entry);
        if (map === undefined) continue;
        const { seriesIndex, min, max } = map;
        const colors = parseUnknownRecord(map.inRange)?.color;
        const isOfSeries = seriesIndex === undefined || seriesIndex === series || (isUnknownArray(seriesIndex) && seriesIndex.includes(series));
        if (!isOfSeries || typeof min !== "number" || typeof max !== "number" || !isUnknownArray(colors)) continue;
        return { min, max, colors: colors.filter((color) => typeof color === "string") };
    }
    return undefined;
}

/** The red, green, and blue of each place of the palette. */
function paletteOf(echarts: ChartRuntime, colors: string[]): Uint8Array {
    const palette = new Uint8Array(3 * (EMPTY + 1));
    for (let place = 0; place < EMPTY; place += 1) {
        const color = echarts.color.lerp(place / (EMPTY - 1), colors);
        const parts = typeof color === "string" ? echarts.color.parse(color) : undefined;
        if (parts !== undefined) palette.set(parts.slice(0, 3), 3 * place);
    }
    return palette;
}

/** One PNG with a place of the palette for each pixel. A line that is the line before it holds only zeros, thus a high cell costs nothing. */
function matrixPng(cells: Uint8Array, columns: number, rows: number, { width, height }: ImageSize, palette: Uint8Array): Uint8Array {
    const lines = new Uint8Array(height * (width + 1));
    let before = -1;
    for (let y = 0; y < height; y += 1) {
        const at = y * (width + 1);
        const row = Math.floor((y * rows) / height);
        if (row === before) {
            lines[at] = FILTER_UP;
            continue;
        }
        before = row;
        for (let x = 0; x < width; x += 1) lines[at + 1 + x] = cells[row * columns + Math.floor((x * columns) / width)] ?? EMPTY;
    }
    const header = Buffer.alloc(13);
    header.writeUInt32BE(width, 0);
    header.writeUInt32BE(height, 4);
    header.set([8, PALETTE_COLORS], 8);
    const alpha = new Uint8Array(EMPTY + 1).fill(255);
    alpha[EMPTY] = 0;
    return Buffer.concat([
        PNG_START,
        pngPart("IHDR", header),
        pngPart("PLTE", palette),
        pngPart("tRNS", alpha),
        pngPart("IDAT", deflateSync(lines)),
        pngPart("IEND", new Uint8Array()),
    ]);
}

const PNG_START = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
/** The number of the PNG format for a line that adds up with the line before it. */
const FILTER_UP = 2;
/** The number of the PNG format for a pixel that names a place of the palette. */
const PALETTE_COLORS = 3;

function pngPart(name: string, data: Uint8Array): Buffer {
    const body = Buffer.concat([Buffer.from(name, "latin1"), data]);
    const part = Buffer.alloc(body.length + 8);
    part.writeUInt32BE(data.length, 0);
    part.set(body, 4);
    part.writeUInt32BE(crc32(body), body.length + 4);
    return part;
}
