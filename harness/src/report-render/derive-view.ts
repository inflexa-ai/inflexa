/**
 * The chart of a view of a table, with its facts: the one derivation for the picture of the agent and for the plot of the
 * workbench, thus both show the same rows, names, and counts.
 *
 * Browser-safe.
 */

import { err, ok, type Result } from "neverthrow";

import type { ChartBlock } from "../contracts/report-blocks.js";
import type { ArtifactTableReference } from "../contracts/report-reference.js";
import { isUnknownArray } from "../lib/unknown-array.js";
import { parseUnknownRecord } from "../lib/unknown-containers.js";
import { deriveChart, type DerivedChart, type EchartOption } from "./chart.js";
import type { ChartGroup } from "./figures/common.js";
import type { RenderTrack } from "./types.js";
import { MAX_FACT_GROUPS, MAX_FACT_NAMES, shortText, type ViewFacts } from "./view-facts.js";
import { drawSettings, type ChartSize, type LookedChart } from "./view-look.js";
import { cellOf, chartColumns, chartRows, shownRows, type ChartView, type ViewTable } from "./view-rows.js";

/** The tables of a view: its own, and the ones of the trees of a heatmap. */
export type ViewTables = { readonly table: ViewTable; readonly trees: { readonly x?: ViewTable; readonly y?: ViewTable } };

/** `shown` is the place in the file of each row of the chart. */
export type DerivedView = DerivedChart & Pick<LookedChart, "seriesGroups"> & { readonly shown: readonly number[]; readonly facts: ViewFacts };

/** Derive the chart of a view from its tables. `size` is the size of the chart in an app, and the page has its own. The error is a sentence for the reader of a refusal. */
export function deriveView(view: ChartView, { table, trees }: ViewTables, size?: ChartSize): Result<DerivedView, string> {
    const shown = shownRows(view, table);
    if (shown.isErr()) return err(shown.error);
    if (shown.value.length === 0) return err(`no row passes the filters of the view, and the file has ${String(table.rowCount)} rows; nothing was drawn`);

    const inputs = {
        trees: { x: treeOf(trees.x), y: treeOf(trees.y) },
        file: { places: shown.value, groups: () => groupsOf(view, table, allRows(table)).map(({ name }) => name) },
    };
    const derived = deriveChart(blockOf(view), chartRows(table, shown.value), chartColumns(view.chart), inputs);
    if (derived.isErr()) return err(derived.error.detail);
    const looked = drawSettings(derived.value, { view, table, shown: shown.value, size });
    if (looked.isErr()) return err(looked.error);
    const { option, seriesRows, seriesGroups, names, leftOut } = looked.value;
    const { groups } = derived.value;
    const facts: ViewFacts = {
        rows: { file: table.rowCount, shown: shown.value.length },
        groups: [...(groups ?? groupsOf(view, table, shown.value))]
            .sort((a, b) => b.rows - a.rows)
            .slice(0, MAX_FACT_GROUPS)
            .map(({ name, rows }) => ({ name: shortText(name), rows })),
        names: [...new Set(names ?? namesOf(option, view, table, shown.value))].slice(0, MAX_FACT_NAMES).map((name) => shortText(name)),
        leftOut,
    };
    return ok({ ...derived.value, option, seriesRows, seriesGroups, shown: shown.value, facts });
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

function treeOf(table: ViewTable | undefined): RenderTrack | undefined {
    if (table === undefined) return undefined;
    return {
        rows: chartRows(table, allRows(table)),
        columns: [...table.columns.keys()],
    };
}

const allRows = ({ rowCount }: ViewTable): number[] => Array.from({ length: rowCount }, (_, index) => index);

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
function namesOf(option: EchartOption, { chart }: ChartView, { columns }: ViewTable, shown: readonly number[]): string[] {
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
    for (const index of shown) {
        const value = cellOf(column, index);
        if (value !== undefined && names.has(String(value))) cells.add(String(value));
    }
    return [...names].filter((name) => cells.has(name));
}
