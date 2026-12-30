/**
 * The picture of a view of a table for the chat, with the facts that a picture cannot give exactly. It runs in a decode
 * worker (`workspace/decode-tasks.ts`): the layout and the marks of a figure take seconds for many rows, and they block
 * their process.
 */

import type { PresentationFigure } from "../contracts/chat-parts.js";
import { parseUnknownRecord } from "../lib/unknown-containers.js";
import { svgPng } from "../lib/svg-png.js";
import { loadChartRuntime, plottedPoints, renderChartSvg, thinPointLayers } from "./chart-export.js";
import { thinnedNames } from "./chart-renderers.js";
import type { ChartRow } from "./chart.js";
import { deriveView, type CountedTable } from "./derive-view.js";
import { CHART_GROUND, chartPageSize, SCATTER_CROWD_ROWS, type ChartExportSize } from "./design.js";
import { imageDataUrl } from "./figure-image.js";
import { FEWER_MARKS, tooManyMarks } from "./mark-limits.js";
import { matrixImages } from "./matrix-image.js";
import type { ViewFacts } from "./view-facts.js";
import { sizesWholeText, VIEW_TEXT_PX } from "./view-look.js";
import { viewTable, type ChartView, type ViewTable } from "./view-rows.js";

/**
 * The rows of one file that a view reads. `hasTypes` says that the format of the file tells a number from a text.
 * `categories` holds the ones of a column, by its name.
 */
export type ViewFileRows = {
    readonly columns: string[];
    readonly rows: ChartRow[];
    readonly hasTypes: boolean;
    readonly categories?: ReadonlyMap<string, readonly string[]>;
    readonly textColumns?: ReadonlySet<string>;
};

export type ViewCardInput = {
    readonly title: string | undefined;
    readonly view: ChartView;
    /** The most bytes of the markup, and the most characters of the card. */
    readonly limits: { readonly markupBytes: number; readonly cardChars: number };
    readonly wasm: string;
    readonly fonts: readonly string[];
};

export type ViewFiles<File> = { readonly table: File; readonly trees: { readonly x?: File; readonly y?: File }; readonly tests?: File; readonly track?: File };

/** `card` is the JSON of the title, the markup, and the figure where it fits. `png` is the picture that the agent sees. */
export type ViewCardAnswer =
    | { readonly kind: "card"; readonly card: string; readonly png: Uint8Array; readonly facts: ViewFacts }
    | { readonly kind: "unreadable"; readonly detail: string }
    /** The view is right, and only its picture has too many marks. */
    | { readonly kind: "over_marks"; readonly detail: string };

/** The fewest characters of one point in the JSON of an option: `[1,2],`. */
const POINT_MIN_CHARS = 6;

/** A single name or label past this length stalls ECharts layout or resvg rasterization long before the point limit applies. */
const MAX_RENDERED_TEXT_CHARS = 20_000;

function longestOptionText(root: unknown): number {
    let longest = 0;
    const stack: unknown[] = [root];
    const seen = new Set<object>();
    while (stack.length > 0) {
        const value = stack.pop();
        if (typeof value === "string") {
            if (value.length > longest) longest = value.length;
            continue;
        }
        if (Array.isArray(value)) {
            if (seen.has(value)) continue;
            seen.add(value);
            for (const entry of value) stack.push(entry);
            continue;
        }
        const record = parseUnknownRecord(value);
        if (record === undefined || seen.has(record)) continue;
        seen.add(record);
        for (const entry of Object.values(record)) stack.push(entry);
    }
    return longest;
}

export async function viewCard({ title, view, limits, wasm, fonts }: ViewCardInput, files: ViewFiles<ViewFileRows> | CountedTable): Promise<ViewCardAnswer> {
    const tables =
        "alterations" in files
            ? files
            : {
                  table: tableOf(files.table),
                  trees: { x: files.trees.x && tableOf(files.trees.x), y: files.trees.y && tableOf(files.trees.y) },
                  tests: files.tests && tableOf(files.tests),
                  track: files.track && tableOf(files.track),
              };
    const chart = deriveView(view, tables);
    if (chart.isErr()) return { kind: "unreadable", detail: chart.error };
    const { option, bodyPx, widthPx, facts, seriesGroups, countedMarks } = chart.value;
    const tooMany = tooManyMarks(view.chart.type, option, countedMarks ?? facts.rows.shown, new Set(seriesGroups.filter((group) => group !== undefined)).size);
    if (tooMany !== undefined) return { kind: "over_marks", detail: tooMany };
    const page = chartPageSize(bodyPx, widthPx);
    const size = sizesWholeText(view.chart.type) ? { ...page, textPx: VIEW_TEXT_PX[view.look.textSize ?? "medium"] } : page;

    const longest = longestOptionText(option);
    if (longest > MAX_RENDERED_TEXT_CHARS) {
        return {
            kind: "over_marks",
            detail: `the chart has a name or label of ${longest.toLocaleString("en-US")} characters, which is too long for a picture; use shorter names or show the table itself`,
        };
    }
    const echarts = await loadChartRuntime();
    const points = plottedPoints(option);
    // Each step from here lays the chart out, thus the cells of a large matrix are one image before it.
    const light = matrixImages(echarts, option);
    const drawn = plottedPoints(light) > SCATTER_CROWD_ROWS ? thinPointLayers(echarts, light, size) : undefined;
    if (drawn?.isErr() === true) return { kind: "unreadable", detail: `the chart runtime refused the figure: ${drawn.error}` };
    const svg = renderChartSvg(echarts, drawn?.unwrapOr(light) ?? light, size);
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
    if (card === undefined) return { kind: "over_marks", detail: `the picture of the chart is too large for the chat; ${FEWER_MARKS}` };
    const names = thinnedNames(option, size.textPx, size.heightPx);
    if (names === undefined) return { kind: "card", card, png: picture.png, facts };
    const some = `the picture prints only some of the ${names.toLocaleString("en-US")} names`;
    return { kind: "card", card, png: picture.png, facts: { ...facts, cut: facts.cut === undefined ? some : `${facts.cut}, and ${some}` } };
}

function tableOf({ columns, rows, hasTypes, categories, textColumns }: ViewFileRows): ViewTable {
    return viewTable(columns, rows, hasTypes, categories, textColumns);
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
