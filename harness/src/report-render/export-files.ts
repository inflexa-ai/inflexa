/** The two files of a report, from its view alone: one HTML file and one Word file. Nothing stores a file. */

import { readFile } from "node:fs/promises";

import { err, ok, type Result } from "neverthrow";

import type { ReportView, ReportViewChart } from "../contracts/report-view.js";
import { allWithConcurrency } from "../lib/async-utils.js";
import { resolveReportAssetFromInstallation } from "./asset-lookup.js";
import { CHART_RUNTIME_ASSET, PAGE_SCRIPT_ASSET, type ResolveReportAsset } from "./assets.js";
import { chartPng, chartSvg, PICTURE_SCALE } from "./block-picture.js";
import { plottedPoints } from "./chart-export.js";
import { CHART_EXPORT_SIZES, chartPageSize, exportSizeFor, SCATTER_CROWD_ROWS } from "./design.js";
import { WORD_COLUMN_PX, writeDocx, type DocumentPicture } from "./docx.js";
import { figureImage, imageBox, imageDataUrl } from "./figure-image.js";
import { fontFace, PAGE_FONTS } from "./page-css.js";
import { createDrawSvg, type DrawSvg } from "./picture.js";
import { renderReportPage, type ChartImage } from "./report-page.js";

/** One block whose picture did not draw. */
export type ReportFileError = { readonly type: "picture_failed"; readonly blockId: string; readonly detail: string };

export type ReportFiles = {
    html(view: ReportView): Promise<Result<string, ReportFileError>>;
    docx(view: ReportView): Promise<Result<Uint8Array, ReportFileError>>;
};

/** The pictures that draw at the same time for one file. */
const DRAWS_AT_ONCE = 2;

export function createReportFiles(resolveAsset: ResolveReportAsset = resolveReportAssetFromInstallation): ReportFiles {
    const draw = createDrawSvg(resolveAsset);
    const fontFaces = once(() => pageFontFaces(resolveAsset));
    const chartRuntime = once(() => readFile(resolveAsset(CHART_RUNTIME_ASSET.specifier), "utf8"));
    const pageScript = once(() => readFile(resolveAsset(PAGE_SCRIPT_ASSET.specifier), "utf8"));
    return {
        async html(view) {
            const charts = await drawn(chartsOf(view), (chart) => pageImage(draw, chart));
            if (charts.isErr()) return err(charts.error);
            const scripts = await Promise.all(charts.value.size > 0 ? [chartRuntime(), pageScript()] : [pageScript()]);
            return ok(renderReportPage(view, { charts: charts.value, fontFaces: await fontFaces(), scripts }));
        },
        async docx(view) {
            const charts = await drawn(chartsOf(view), (chart) => wordChart(draw, chart));
            if (charts.isErr()) return err(charts.error);
            const figures = await drawn(figuresOf(view), (src) => wordFigure(draw, src));
            if (figures.isErr()) return err(figures.error);
            return ok(writeDocx(view, new Map([...charts.value, ...figures.value])));
        },
    };
}

/** The value of the first load that succeeds. A failed load runs again at the next call. */
function once<T>(load: () => Promise<T>): () => Promise<T> {
    let loaded: Promise<T> | undefined;
    return () => {
        loaded ??= load().catch((cause: unknown) => {
            loaded = undefined;
            throw cause;
        });
        return loaded;
    };
}

async function pageFontFaces(resolveAsset: ResolveReportAsset): Promise<string> {
    const faces = await Promise.all(PAGE_FONTS.map(async (font) => fontFace(font, await readFile(resolveAsset(font.asset.specifier)))));
    return faces.join("\n");
}

function chartsOf(view: ReportView): Array<[string, ReportViewChart]> {
    return Object.entries(view.values).flatMap(([id, value]): Array<[string, ReportViewChart]> => (value.type === "chart" ? [[id, value]] : []));
}

function figuresOf(view: ReportView): Array<[string, string]> {
    return Object.entries(view.values).flatMap(([id, value]): Array<[string, string]> => (value.type === "figure" ? [[id, value.src]] : []));
}

/** Draw each item, and stop at the first block whose picture did not draw. */
async function drawn<T, P>(
    items: ReadonlyArray<[string, T]>,
    drawOne: (item: T) => Promise<Result<P, string>>,
): Promise<Result<Map<string, P>, ReportFileError>> {
    const pictures = await allWithConcurrency(
        items.map(
            ([, item]) =>
                () =>
                    drawOne(item),
        ),
        DRAWS_AT_ONCE,
    );
    const byBlock = new Map<string, P>();
    for (const [index, [blockId]] of items.entries()) {
        const picture = pictures[index];
        if (picture === undefined) continue;
        if (picture.isErr()) return err({ type: "picture_failed", blockId, detail: picture.error });
        byBlock.set(blockId, picture.value);
    }
    return ok(byBlock);
}

/** The image of a chart on the page: its SVG, or a PNG for a cloud of points whose SVG takes many megabytes. */
async function pageImage(draw: DrawSvg, chart: ReportViewChart): Promise<Result<ChartImage, string>> {
    const size = chartPageSize(chart.heightPx, chart.widthPx);
    const { widthPx, heightPx } = size;
    if (plottedPoints(chart.option) <= SCATTER_CROWD_ROWS) {
        return (await chartSvg(chart, size)).map((svg) => ({ src: imageDataUrl("image/svg+xml", svg), widthPx, heightPx }));
    }
    return (await chartPng(draw, chart, size)).map((bytes) => ({ src: imageDataUrl("image/png", bytes), widthPx, heightPx }));
}

/** The picture of a chart in the Word file: the double journal column. */
async function wordChart(draw: DrawSvg, chart: ReportViewChart): Promise<Result<DocumentPicture, string>> {
    const size = exportSizeFor(CHART_EXPORT_SIZES.double, chart.heightPx);
    return (await chartPng(draw, chart, size)).map((bytes) => ({ mediaType: "image/png", bytes, widthPx: size.widthPx, heightPx: size.heightPx }));
}

/**
 * The picture of a figure in the Word file, or `undefined` for an image that Word does not show. A PNG, a JPEG, and a GIF
 * go as they are. An SVG draws to a PNG at the width of the text column.
 */
async function wordFigure(draw: DrawSvg, src: string): Promise<Result<DocumentPicture | undefined, string>> {
    const image = figureImage(src);
    if (image.mediaType !== "image/svg+xml") {
        const box = imageBox(image);
        return ok(box === undefined ? undefined : { ...image, ...box });
    }
    const png = await draw(image.bytes, WORD_COLUMN_PX * PICTURE_SCALE);
    if (png.isErr()) return err(png.error);
    const picture = { mediaType: "image/png", bytes: png.value };
    const box = imageBox(picture);
    return ok(box === undefined ? undefined : { ...picture, widthPx: box.widthPx / PICTURE_SCALE, heightPx: box.heightPx / PICTURE_SCALE });
}
