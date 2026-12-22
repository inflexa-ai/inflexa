/** The pictures of a chart and of a figure of a report view. */

import { err, ok, type Result } from "neverthrow";

import type { ReportViewChart, ReportViewFigure } from "../contracts/report-view.js";
import { loadChartRuntime, renderChartSvg } from "./chart-export.js";
import { CHART_PAGE_WIDTH_PX, chartPageSize, type ChartExportSize } from "./design.js";
import { figureImage, type FigureImage } from "./figure-image.js";
import type { DrawSvg } from "./picture.js";

/** The pixels of a drawn PNG for each CSS pixel. */
export const PICTURE_SCALE = 2;

export async function chartSvg(chart: ReportViewChart, size: ChartExportSize): Promise<Result<Uint8Array, string>> {
    return renderChartSvg(await loadChartRuntime(), chart.option, size).map((svg) => new TextEncoder().encode(svg));
}

export async function chartPng(draw: DrawSvg, chart: ReportViewChart, size: ChartExportSize, scale = PICTURE_SCALE): Promise<Result<Uint8Array, string>> {
    const svg = await chartSvg(chart, size);
    return svg.isErr() ? err(svg.error) : draw(svg.value, size.widthPx * scale);
}

/** The picture that the page shows for one block. A raster figure goes as it is, because the picture library draws a WebP blank. */
export async function pagePicture(draw: DrawSvg, value: ReportViewChart | ReportViewFigure): Promise<Result<FigureImage, string>> {
    if (value.type === "chart") {
        const png = await chartPng(draw, value, chartPageSize(value.heightPx, value.widthPx), 1);
        return png.map((bytes) => ({ mediaType: "image/png", bytes }));
    }
    const image = figureImage(value.src);
    if (image.mediaType !== "image/svg+xml") return ok(image);
    return (await draw(image.bytes, CHART_PAGE_WIDTH_PX)).map((bytes) => ({ mediaType: "image/png", bytes }));
}
