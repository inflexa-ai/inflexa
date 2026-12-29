/**
 * The types of a chart. A report and a view have the same ones: `ChartBlockSchema` takes its types from this list, and
 * `VIEW_CHARTS` compiles only with one member for each of them.
 *
 * Browser-safe: no import.
 */
export const CHART_TYPES = [
    "bar",
    "line",
    "scatter",
    "histogram",
    "box",
    "heatmap",
    "pie",
    "violin",
    "stacked-bar",
    "normalized-bar",
    "radar",
    "volcano",
    "manhattan",
    "ma",
    "km",
    "pca",
    "embedding",
    "dotplot",
    "forest",
    "roc",
    "qq",
    "gsea",
    "oncoprint",
    "lollipop",
    "upset",
    "sankey",
    "locuszoom",
    "network",
    "chord",
    "waterfall",
    "swimmer",
    "beeswarm",
] as const;

export type ChartType = (typeof CHART_TYPES)[number];

/** The arrangement of bars. `x` stays the category in both. */
export const CHART_ORIENTATIONS = ["vertical", "horizontal"] as const;
