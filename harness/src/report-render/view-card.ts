/**
 * The picture of a view of a table for the chat, with the facts that a picture cannot give exactly. It runs in a decode
 * worker (`workspace/decode-tasks.ts`): the layout and the marks of a figure take seconds for many rows, and they block
 * their process.
 */

import { z } from "zod";

import type { PresentationFigure } from "../contracts/chat-parts.js";
import type { ChartBlock } from "../contracts/report-blocks.js";
import type { ArtifactTableReference } from "../contracts/report-reference.js";
import { ViewSchema } from "../contracts/view.js";
import { isUnknownArray } from "../lib/unknown-array.js";
import { svgPng } from "../lib/svg-png.js";
import { parseUnknownRecord } from "../lib/unknown-containers.js";
import { loadChartRuntime, onePathLayers, plottedPoints, renderChartSvg, thinPointLayers } from "./chart-export.js";
import { deriveChart, type ChartRow, type EchartOption } from "./chart.js";
import { CHART_GROUND, chartPageSize, SCATTER_CROWD_ROWS, type ChartExportSize } from "./design.js";
import { imageDataUrl } from "./figure-image.js";
import type { ChartGroup } from "./figures/common.js";
import type { RenderTrack } from "./types.js";
import { cellOf, chartColumns, chartRows, shownRows, viewTable, type ChartView, type ViewTable } from "./view-rows.js";

/** The rows of one file that a view reads. `hasTypes` says that the format of the file tells a number from a text. */
export type ViewFileRows = { readonly columns: string[]; readonly rows: ChartRow[]; readonly hasTypes: boolean };

export type ViewCardInput = {
    readonly title: string | undefined;
    readonly view: ChartView;
    /** The most bytes of the markup, and the most characters of the card. */
    readonly limits: { readonly markupBytes: number; readonly cardChars: number };
    readonly wasm: string;
    readonly fonts: readonly string[];
};

export type ViewFiles<File> = { readonly table: File; readonly trees: { readonly x?: File; readonly y?: File } };

const LEFT_OUT = ["axes", "labels", "look", "selection"] as const;

/** What the agent reads beside the picture. `leftOut` names what the view sets and the picture does not show. */
export const ViewFactsSchema = z.object({
    rows: z.object({ file: z.number(), shown: z.number() }),
    groups: z.array(z.object({ name: z.string(), rows: z.number() })),
    names: z.array(z.string()),
    leftOut: z.array(z.enum(LEFT_OUT)),
});
export type ViewFacts = z.infer<typeof ViewFactsSchema>;

/** `card` is the JSON of the title, the markup, and the figure where it fits. `png` is the picture that the agent sees. */
export type ViewCardAnswer =
    | { readonly kind: "card"; readonly card: string; readonly png: Uint8Array; readonly facts: ViewFacts }
    | { readonly kind: "unreadable"; readonly detail: string };

const MAX_FACT_GROUPS = 50;

/** The fewest characters of one point in the JSON of an option: `[1,2],`. */
const POINT_MIN_CHARS = 6;

export async function viewCard({ title, view, limits, wasm, fonts }: ViewCardInput, files: ViewFiles<ViewFileRows>): Promise<ViewCardAnswer> {
    const table = viewTable(files.table.columns, files.table.rows, files.table.hasTypes);
    const shown = shownRows(view, table);
    if (shown.isErr()) return { kind: "unreadable", detail: shown.error };
    if (shown.value.length === 0)
        return { kind: "unreadable", detail: `no row passes the filters of the view, and the file has ${String(table.rowCount)} rows; nothing was drawn` };

    const trees = { x: treeOf(files.trees.x), y: treeOf(files.trees.y) };
    const derived = deriveChart(blockOf(view), chartRows(table, shown.value), chartColumns(view.chart), { trees });
    if (derived.isErr()) return { kind: "unreadable", detail: derived.error.detail };
    const { option, bodyPx, widthPx, groups } = derived.value;
    const size = chartPageSize(bodyPx, widthPx);
    const facts: ViewFacts = {
        rows: { file: table.rowCount, shown: shown.value.length },
        groups: [...(groups ?? groupsOf(view, table, shown.value))].sort((a, b) => b.rows - a.rows).slice(0, MAX_FACT_GROUPS),
        names: namesOf(option, view, table),
        leftOut: leftOutOf(view),
    };

    const echarts = await loadChartRuntime();
    const points = plottedPoints(option);
    const drawn = points > SCATTER_CROWD_ROWS ? thinPointLayers(echarts, option, size).map(onePathLayers) : undefined;
    if (drawn?.isErr() === true) return { kind: "unreadable", detail: `the chart runtime refused the figure: ${drawn.error}` };
    const svg = renderChartSvg(echarts, drawn?.unwrapOr(option) ?? option, size);
    if (svg.isErr()) return { kind: "unreadable", detail: `the chart runtime refused the figure: ${svg.error}` };
    const marks = withGround(svg.value);
    const picture = await svgPng({ svg: new TextEncoder().encode(marks), widthPx: size.widthPx, wasm, fonts });
    if (picture.kind === "unreadable") return picture;

    // The figure holds each point, also when the picture does not, because a client zooms into it. The JSON of a figure
    // that cannot fit would take more memory than the draw.
    const canFit = points * POINT_MIN_CHARS <= limits.cardChars;
    const figure: PresentationFigure | undefined = canFit ? { type: view.chart.type, option, heightPx: bodyPx, widthPx } : undefined;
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
    return { kind: "card", card, png: picture.png, facts };
}

function blockOf({ chart, source, columnNames }: ChartView): ChartBlock & { readonly chartType: string } {
    const { type, trees, thresholds, ...encoding } = { trees: undefined, thresholds: undefined, ...chart };
    const treeOn = (axis: "x" | "y"): NonNullable<ChartBlock["trees"]>["x"] => {
        const tree = trees?.[axis];
        if (tree === undefined) return undefined;
        const { dataPath, ...columns } = tree;
        return { binding: unpinned(dataPath), ...columns };
    };
    return {
        kind: "chart",
        id: "figure",
        binding: { ...unpinned(source.path), columnLabels: Object.fromEntries(columnNames.map(({ column, name }) => [column, name])) },
        chartType: type,
        encoding,
        thresholds,
        trees: trees === undefined ? undefined : { x: treeOn("x"), y: treeOn("y") },
    };
}

/** A chat figure pins no file. The derivation reads only the names of the columns from the binding. */
function unpinned(path: string): ArtifactTableReference {
    return { kind: "artifact-table", path, hash: "none:0" };
}

function treeOf(file: ViewFileRows | undefined): RenderTrack | undefined {
    if (file === undefined) return undefined;
    const table = viewTable(file.columns, file.rows, file.hasTypes);
    return { rows: chartRows(table, [...file.rows.keys()]), columns: file.columns };
}

/** The rows of each value of the group column. A chart with no such column has no groups. */
function groupsOf({ chart }: ChartView, { columns }: ViewTable, shown: readonly number[]): ChartGroup[] {
    const column = "group" in chart && chart.group !== undefined ? columns.get(chart.group) : undefined;
    if (column === undefined) return [];
    const counts = new Map<string, number>();
    for (const index of shown) {
        const value = cellOf(column, index);
        if (value !== undefined) counts.set(String(value), (counts.get(String(value)) ?? 0) + 1);
    }
    return [...counts].map(([name, rows]) => ({ name, rows }));
}

/** The names that the option writes beside its points. A label of another thing, for example of a chromosome, is no cell of the label column. */
function namesOf(option: EchartOption, { chart }: ChartView, { columns }: ViewTable): string[] {
    const column = "label" in chart && chart.label !== undefined ? columns.get(chart.label) : undefined;
    if (column === undefined || !isUnknownArray(option.series)) return [];
    const names = new Set<string>();
    for (const entry of option.series) {
        const series = parseUnknownRecord(entry);
        if (parseUnknownRecord(series?.label)?.show !== true || !isUnknownArray(series?.data)) continue;
        for (const item of series.data) {
            const name = parseUnknownRecord(item)?.name;
            if (typeof name === "string") names.add(name);
        }
    }
    const cells = new Set<string>();
    for (const value of column.values) if (names.has(String(value))) cells.add(String(value));
    return [...names].filter((name) => cells.has(name));
}

/** A view that sets nothing, thus each member holds its default. */
const PLAIN = ViewSchema.parse({ kind: "table", source: { path: "-" } });

function leftOutOf(view: ChartView): ViewFacts["leftOut"] {
    const plain: Record<string, unknown> = { ...PLAIN };
    return LEFT_OUT.filter((member) => JSON.stringify(view[member]) !== JSON.stringify(plain[member]));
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
