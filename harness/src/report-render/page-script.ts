/**
 * The script of the HTML file: it draws each chart live, it sorts each table, and it opens the entry of a pressed reference. `scripts/bundle-page.ts` bundles the
 * module into the one classic script that the file holds.
 *
 * The file stands without the script, thus a chart that does not draw keeps its picture.
 */

import type * as Echarts from "echarts";

import { parseUnknownRecord } from "../lib/unknown-containers.js";
import type { EchartOption } from "./chart.js";
import { drawableOption, registerChartParts } from "./chart-draw.js";
import { watchZoom, ZOOM_MIN_WIDTH_PX, zoomToolbox } from "./chart-zoom.js";
import { CHART_PAGE_TEXT_PX, DARK_CHART_STYLE, ECHARTS_DARK_THEME_NAME, ECHARTS_THEME_NAME, LIGHT_CHART_STYLE, type ChartStyle } from "./design.js";
import {
    CELL_VALUE_ATTRIBUTE,
    CHART_DATA_CLASS,
    CHART_DRAWN_CLASS,
    CHART_IMAGE_CLASS,
    CHART_LIVE_CLASS,
    MARKER_CLASS,
    NUMBER_CLASS,
    SORT_CLASS,
    TABLE_ROWS_CLASS,
    type ChartData,
} from "./page-data.js";
import { chartDataOf, defaultTooltip } from "./page-tooltip.js";

/** The chart runtime. Its script stands before this one, in a file that holds a chart. */
declare const echarts: typeof Echarts;

/** The look of the live charts: the name of the theme, and its style. */
type Look = { readonly theme: string; readonly style: ChartStyle };
const LIGHT: Look = { theme: ECHARTS_THEME_NAME, style: LIGHT_CHART_STYLE };
const DARK: Look = { theme: ECHARTS_DARK_THEME_NAME, style: DARK_CHART_STYLE };

/** Draw the chart of one card, and give the function that removes it. The picture stands again after the removal. */
function drawChart(card: Element, image: Element, data: ChartData, { theme, style }: Look): () => void {
    const live = document.createElement("div");
    live.className = CHART_LIVE_CLASS;
    live.setAttribute("role", "img");
    live.setAttribute("aria-label", image.getAttribute("alt") ?? "");
    live.style.height = `${String(data.heightPx)}px`;
    if (data.widthPx !== undefined) live.style.maxWidth = `${String(data.widthPx)}px`;
    // The runtime measures its container, thus the live chart takes its place before it draws.
    card.append(live);
    card.classList.add(CHART_DRAWN_CLASS);
    let chart: Echarts.ECharts | undefined;
    let width: ResizeObserver | undefined;
    const remove = (): void => {
        width?.disconnect();
        chart?.dispose();
        live.remove();
        card.classList.remove(CHART_DRAWN_CLASS);
    };
    try {
        chart = echarts.init(live, theme);
        const tooltip = parseUnknownRecord(data.option.tooltip) ?? defaultTooltip(data.option, chart);
        const option: EchartOption = { ...data.option, tooltip: { confine: true, ...tooltip } };
        if (data.zoom) option.toolbox = { ...zoomToolbox(data.option, style), show: live.clientWidth >= ZOOM_MIN_WIDTH_PX };
        const drawable = drawableOption(option, style);
        chart.setOption(drawable);
        if (data.zoom) watchZoom(chart, drawable);
        width = followWidth(chart, live, data.zoom);
        return remove;
    } catch (cause) {
        remove();
        throw cause;
    }
}

function followWidth(chart: Echarts.ECharts, live: HTMLElement, zoom: boolean): ResizeObserver {
    const observer = new ResizeObserver(() => {
        // The print hides the live chart, and a chart that takes the zero size of a hidden container draws again at each print.
        if (live.clientWidth === 0 || live.clientWidth === chart.getWidth()) return;
        chart.resize();
        if (!zoom) return;
        const show = live.clientWidth >= ZOOM_MIN_WIDTH_PX;
        // The zoom mode outlives its control, and a drag then zooms a chart that shows no way back.
        if (!show) chart.dispatchAction({ type: "takeGlobalCursor", key: "dataZoomSelect", dataZoomSelectActive: false });
        chart.setOption({ toolbox: { show } });
    });
    observer.observe(live);
    return observer;
}

/**
 * Keep the charts near the window live, and each other chart as its picture. A live chart holds a canvas of some
 * megabytes, and a report has no bound on its count of charts.
 */
function watchCharts(blocks: Iterable<Element>): void {
    const removals = new Map<Element, () => void>();
    const dark = matchMedia("(prefers-color-scheme: dark)");
    let look = dark.matches ? DARK : LIGHT;
    const draw = (card: Element): void => {
        const image = card.querySelector(`.${CHART_IMAGE_CLASS}`);
        const block = card.querySelector(`.${CHART_DATA_CLASS}`);
        if (removals.has(card) || !image || !block) return;
        try {
            removals.set(card, drawChart(card, image, chartDataOf(block.textContent), look));
        } catch (cause) {
            observer.unobserve(card);
            // oxlint-disable-next-line eslint-js/no-console -- the console of the browser is the one place for a fault of the page
            console.error("The live chart did not draw. The picture stays.", cause);
        }
    };
    const remove = (card: Element): void => {
        removals.get(card)?.();
        removals.delete(card);
    };
    const observer = new IntersectionObserver(
        (entries) => {
            for (const { target, isIntersecting } of entries) (isIntersecting ? draw : remove)(target);
        },
        { rootMargin: `${String(LIVE_WINDOWS * document.documentElement.clientHeight)}px 0px` },
    );
    for (const { parentElement: card } of blocks) if (card) observer.observe(card);
    dark.addEventListener("change", () => {
        const next = dark.matches ? DARK : LIGHT;
        // A browser gives the light setting to a print, and a chart that draws again loses its zoom.
        if (next === look || matchMedia("print").matches) return;
        look = next;
        for (const card of [...removals.keys()]) {
            remove(card);
            draw(card);
        }
    });
}

/**
 * The distance from the window at which a chart is live, in heights of the window. The observer reads a percentage against
 * the width, thus the margin goes to it in pixels.
 */
const LIVE_WINDOWS = 2;

const TEXT_ORDER = new Intl.Collator("en", { numeric: true });

/** The order of two cells, ascending. */
type CellOrder = (a: string, b: string) => number;

function sortTable(table: Element): void {
    const body = table.querySelector("tbody");
    const headers = [...table.querySelectorAll("th")];
    if (!body) return;
    const initial = [...body.querySelectorAll("tr")];
    for (const [column, header] of headers.entries()) {
        const button = document.createElement("button");
        button.type = "button";
        button.className = SORT_CLASS;
        button.append(...header.childNodes);
        header.append(button);
        button.addEventListener("click", () => {
            const direction = header.getAttribute("aria-sort");
            for (const other of headers) other.removeAttribute("aria-sort");
            if (direction === "descending") {
                body.append(...initial);
                return;
            }
            const next = direction === "ascending" ? "descending" : "ascending";
            header.setAttribute("aria-sort", next);
            body.append(...sortedRows(initial, column, header.classList.contains(NUMBER_CLASS), next === "ascending" ? 1 : -1));
        });
    }
}

function sortedRows(rows: readonly Element[], column: number, numeric: boolean, sign: 1 | -1): Element[] {
    const order: CellOrder = numeric ? (a, b) => Number(a) - Number(b) : (a, b) => TEXT_ORDER.compare(a, b);
    const keyed = rows.map((row) => ({ row, cell: cellValue(row.children[column]) }));
    const present = keyed.filter(({ cell }) => cell.trim() !== "" && !(numeric && Number.isNaN(Number(cell))));
    const kept = new Set(present);
    const absent = keyed.filter((entry) => !kept.has(entry));
    present.sort((a, b) => sign * order(a.cell, b.cell));
    return [...present, ...absent].map(({ row }) => row);
}

function cellValue(cell: Element | undefined): string {
    return cell?.getAttribute(CELL_VALUE_ATTRIBUTE) ?? cell?.textContent ?? "";
}

const chartData = document.querySelectorAll(`.${CHART_DATA_CLASS}`);
if (chartData.length > 0) {
    registerChartParts(echarts);
    // A canvas draws a text in the font of the system while the font of the page loads, and it does not draw it again.
    void document.fonts.load(`${String(CHART_PAGE_TEXT_PX)}px Inter`).finally(() => watchCharts(chartData));
}
for (const table of document.querySelectorAll(`.${TABLE_ROWS_CLASS}`)) sortTable(table);
document.addEventListener("click", ({ target }) => {
    const link = target instanceof Element ? target.closest(`.${MARKER_CLASS} a`) : null;
    const entry = document.querySelector(link?.getAttribute("href") ?? ":not(*)");
    if (entry instanceof HTMLDetailsElement) entry.open = true;
});
