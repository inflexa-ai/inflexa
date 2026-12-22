/** What the HTML file gives to its page script: the class names that the two share, and the data of one chart. */

import type { EchartOption } from "./chart.js";

/** The data block of one chart. It stands after the picture in the card of the chart. */
export const CHART_DATA_CLASS = "report-chart-data";

/** The still picture of a chart, the live chart, and the card whose live chart drew. */
export const CHART_IMAGE_CLASS = "report-chart-image";
export const CHART_LIVE_CLASS = "report-chart-live";
export const CHART_DRAWN_CLASS = "report-chart-drawn";

export const TABLE_ROWS_CLASS = "report-table-rows";
export const SORT_CLASS = "report-sort";

/** The raised number of a reference. Its link names the entry of the reference list. */
export const MARKER_CLASS = "report-marker";

/** The attribute of a numeric cell whose text is not its number. It is empty for a cell with no number. */
export const CELL_VALUE_ATTRIBUTE = "data-value";
export const NUMBER_CLASS = "report-number";

export type ChartData = {
    readonly option: EchartOption;
    readonly heightPx: number;
    /** The width of a figure of a fixed size. Each other chart takes the width of its card. */
    readonly widthPx?: number;
    readonly zoom: boolean;
};
