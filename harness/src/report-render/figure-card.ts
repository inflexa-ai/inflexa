/**
 * The picture of a figure for the chat, from the rows of its table. It runs in a decode worker (`workspace/decode-tasks.ts`):
 * the layout and the marks of a figure take seconds for some thousand rows, and they block their process.
 */

import type { PresentationFigure } from "../contracts/chat-parts.js";
import type { ChartBlock } from "../contracts/report-blocks.js";
import { unpackRows, type PackedRows } from "../lib/packed-rows.js";
import { svgPng } from "../lib/svg-png.js";
import { loadChartRuntime, renderChartSvg } from "./chart-export.js";
import { deriveChart, type ChartRow } from "./chart.js";
import { CHART_GROUND, chartPageSize, type ChartExportSize } from "./design.js";
import { imageDataUrl } from "./figure-image.js";
import type { RenderTrack } from "./types.js";

export type FigureTable = PackedRows<ChartRow[string]>;

export type FigureCardInput = {
    readonly title: string | undefined;
    readonly block: ChartBlock & { readonly chartType: string };
    readonly table: FigureTable;
    readonly trees: { readonly x?: FigureTable; readonly y?: FigureTable };
    /** The most bytes of the markup, and the most characters of the card. */
    readonly limits: { readonly markupBytes: number; readonly cardChars: number };
    readonly wasm: string;
    readonly fonts: readonly string[];
};

/** `card` is the JSON of the title, the markup, and the figure where it fits. `png` is the picture that the agent sees. */
export type FigureCardAnswer =
    | { readonly kind: "figure"; readonly card: string; readonly png: Uint8Array }
    | { readonly kind: "unreadable"; readonly detail: string };

export async function figureCard({ title, block, table, trees, limits, wasm, fonts }: FigureCardInput): Promise<FigureCardAnswer> {
    const derived = deriveChart(block, unpackRows(table), table.columns, { trees: { x: treeOf(trees.x), y: treeOf(trees.y) } });
    if (derived.isErr()) return { kind: "unreadable", detail: derived.error.detail };
    const { option, bodyPx, widthPx } = derived.value;
    const size = chartPageSize(bodyPx, widthPx);
    const svg = renderChartSvg(await loadChartRuntime(), option, size);
    if (svg.isErr()) return { kind: "unreadable", detail: `the chart runtime refused the figure: ${svg.error}` };
    const marks = withGround(svg.value);
    const picture = await svgPng({ svg: new TextEncoder().encode(marks), widthPx: size.widthPx, wasm, fonts });
    if (picture.kind === "unreadable") return picture;

    const figure: PresentationFigure = { type: block.chartType, option, heightPx: bodyPx, widthPx };
    const cardOf = (markup: string, member?: PresentationFigure): string | undefined => {
        if (Buffer.byteLength(markup) > limits.markupBytes) return undefined;
        const card = JSON.stringify({ title, markup, figure: member });
        return card.length <= limits.cardChars ? card : undefined;
    };
    let card = cardOf(marks, figure);
    if (card === undefined) {
        const image = pictureSvg(picture.png, size);
        card = cardOf(image, figure) ?? cardOf(marks) ?? cardOf(image);
    }
    if (card === undefined) return { kind: "unreadable", detail: "the picture of the figure is too large for the chat; plot fewer rows" };
    return { kind: "figure", card, png: picture.png };
}

function treeOf(table: FigureTable | undefined): RenderTrack | undefined {
    return table === undefined ? undefined : { rows: unpackRows(table), columns: [...table.columns] };
}

const GROUND = `<rect width="100%" height="100%" fill="${CHART_GROUND}"/>`;

/** The chart runtime draws no ground, and a client can have a dark page. */
function withGround(svg: string): string {
    const inside = svg.indexOf(">") + 1;
    return svg.slice(0, inside) + GROUND + svg.slice(inside);
}

/** One PNG in an SVG. A browser loads nothing from outside for an SVG in an `<img>`, thus the image is a data URL. */
function pictureSvg(png: Uint8Array, { widthPx, heightPx }: ChartExportSize): string {
    const box = `width="${String(widthPx)}" height="${String(heightPx)}"`;
    return `<svg xmlns="http://www.w3.org/2000/svg" ${box} viewBox="0 0 ${String(widthPx)} ${String(heightPx)}">${GROUND}<image ${box} href="${imageDataUrl("image/png", png)}"/></svg>`;
}
