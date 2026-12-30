/** The texts and the guide lines of a chart as the chart runtime places them. */

import type { ChartRuntime } from "../chart-export.js";
import type { EchartOption } from "../chart.js";
import { registerChartParts } from "../chart-draw.js";
import { ECHARTS_THEME_NAME } from "../design.js";
import { overlaps, type Box } from "../figures/label-room.js";
import { parseUnknownRecord } from "../../lib/unknown-containers.js";

export type DrawnText = { readonly text: string; readonly box: Box };
/** `heads` are the circles that a renderer of the charts draws, for example the head of a lollipop. */
export type DrawnLayout = {
    readonly texts: readonly DrawnText[];
    readonly guides: readonly Box[];
    readonly points: readonly Box[];
    readonly heads: readonly Box[];
};

/** The layout in pixels, with y down. A guide line is a dashed line. */
export function drawnLayout(
    echarts: ChartRuntime,
    option: EchartOption,
    size: { readonly widthPx: number; readonly heightPx: number; readonly theme?: string },
): DrawnLayout {
    registerChartParts(echarts);
    const chart = echarts.init(null, size.theme ?? ECHARTS_THEME_NAME, { renderer: "svg", ssr: true, width: size.widthPx, height: size.heightPx });
    try {
        chart.setOption({ ...option, animation: false });
        const texts: DrawnText[] = [];
        const guides: Box[] = [];
        const points: Box[] = [];
        const heads: Box[] = [];
        for (const element of chart.getZr().storage.getDisplayList(true)) {
            const rect = element.getBoundingRect().clone();
            // The runtime draws a point as a symbol of the size 2 around 0, and scales it. A symbol of the legend has its own size.
            const shape = "shape" in element ? parseUnknownRecord(element.shape) : undefined;
            const isPoint = shape?.symbolType !== undefined && rect.x === -1;
            const transform = element.getComputedTransform();
            rect.applyTransform(transform);
            const box = { left: rect.x, right: rect.x + rect.width, bottom: rect.y, top: rect.y + rect.height };
            const style = parseUnknownRecord(element.style);
            if (element.type === "tspan" && typeof style?.text === "string") texts.push({ text: style.text, box });
            else if (isPoint && rect.width > 0) points.push(box);
            else if (element.type === "circle") heads.push(box);
            else if (style?.lineDash === "dashed") {
                // The runtime makes the box of a thin line wider for the pointer. The line draws in the middle of it.
                const [x, y] = [(box.left + box.right) / 2, (box.bottom + box.top) / 2];
                guides.push(rect.width < rect.height ? { ...box, left: x - 0.5, right: x + 0.5 } : { ...box, bottom: y - 0.5, top: y + 0.5 });
            }
        }
        return { texts, guides, points, heads };
    } finally {
        chart.dispose();
    }
}

/** Each pair of a name and a thing that it covers, in words. `names` are the texts beside the points. */
export function coveredNames({ texts, guides }: DrawnLayout, names: readonly string[]): string[] {
    const wanted = new Set(names);
    const found: string[] = [];
    for (const [index, { text, box }] of texts.entries()) {
        if (!wanted.has(text)) continue;
        for (const [other, neighbor] of texts.entries()) if (other !== index && overlaps(box, neighbor.box)) found.push(`${text} on ${neighbor.text}`);
        for (const guide of guides) if (overlaps(box, guide)) found.push(`${text} on a guide line`);
    }
    return found;
}
