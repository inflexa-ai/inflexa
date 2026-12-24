/**
 * The look of the chat agent at a chart, before the person sees it.
 *
 * `draw_chart` draws an ECharts option of the agent or a figure of the report (`draw-figure.ts`), gives the picture to
 * the model, and keeps the chart under an id. `show_user` shows a chart by this id only, thus no chart reaches the person
 * before the agent had its picture.
 */

import { createHash } from "node:crypto";

import { ok, type Result } from "neverthrow";
import { z } from "zod";

import { analysisScopeOf } from "../../auth/types.js";
import { parseJsonAs } from "../../lib/parse-json.js";
import { unwrapOrThrow } from "../../lib/result.js";
import { isUnknownArray } from "../../lib/unknown-array.js";
import { parseUnknownRecord } from "../../lib/unknown-containers.js";
import { TOOL_OUTPUT_KEEP_MAX, type ToolOutputStore } from "../../loop/tool-output.js";
import { chartPageSize } from "../../report-render/design.js";
import { createDrawCard, createDrawFigure } from "../../report-render/picture.js";
import type { WorkspaceFilesystem } from "../../workspace/filesystem.js";
import type { TableRows } from "../script/file-tools.js";
import { readChartTable } from "./chart-table.js";
import { drawFigure, FIGURE_DESCRIPTION, figureCardSchema, figureInput } from "./draw-figure.js";
import { defineTool, withToolResultImage, type Tool, type ToolError } from "../define-tool.js";
import { headerRowCount, normalizeEchartSpec } from "./normalize-echart-spec.js";

export const DRAW_CHART_TOOL_ID = "draw_chart";

/** The size of a chart in a chat: the hosts draw it 320 pixels high. */
const CARD_SIZE = chartPageSize(320);

const chartOption = z.object({
    title: z.string().optional().describe("The heading of the card, and the only title of the chart. It also gives the name of the PNG download."),
    spec: z
        // oxlint-disable-next-line @inflexa-ai/no-empty-schema -- the chart runtime owns the shape of its option
        .record(z.string(), z.unknown())
        .describe(
            "Full ECharts option JSON. Author the data, series, `encode`, and tooltip, and OMIT `title`: an in-spec title is stripped (put stats in `tooltip.formatter`, never in `title.subtext`). Defaults of the layout come from the harness: the legend, the grid margins, the rotation of many category labels, and a PNG `saveAsImage` toolbox. An explicit value of yours wins.",
        ),
    dataPath: z
        .string()
        .optional()
        .describe(
            "Analysis-rooted path of a CSV artifact, for example 'runs/run-abc/step-2/output/de-summary.csv'. Its rows become the `dataset.source`. Author `encode` against its column names (read only its header) and omit `dataset.source`, thus the rows never pass through the context window. If the data is not chart-ready (it needs an aggregate, a filter, or a reshape), make a chart-ready CSV with `run_script` (`read_table`, then `write_derived`), and pass its path. An inline `dataset.source` is only for a handful of numbers that exist in no file.",
        ),
});

const ONE_FORM = "Give `spec`, with an optional `dataPath`, or `figure`, which has its own `dataPath`. Never both.";

const drawChartInput = chartOption
    .partial({ spec: true })
    .extend({ figure: figureInput.optional().describe(FIGURE_DESCRIPTION) })
    .refine(({ spec, dataPath, figure }) => (figure === undefined ? spec !== undefined : spec === undefined && dataPath === undefined), { message: ONE_FORM });

export type DrawChartInput = z.infer<typeof drawChartInput>;

/** A chart as the store keeps it: the option of the agent, or the finished card of a figure. */
const drawnChart = z.union([chartOption, figureCardSchema]);

export type DrawnChart = z.infer<typeof drawnChart>;

export type DrawChartResult =
    | { outcome: "refused"; reason: string }
    | {
          outcome: "drawn";
          chartId: string;
          /** The columns that an `encode` names and that the data does not have. */
          missingColumns: { missing: string[]; columns: string[] } | undefined;
          /** Says that the picture does not show each row of the file. */
          note: string | undefined;
      };

export type DrawChartToolDeps = { readonly workspaceFs: WorkspaceFilesystem; readonly toolOutputStore: ToolOutputStore };

/** The chart that `draw_chart` kept under `chartId`, or `undefined` for an id that it did not give in this analysis. */
export async function readDrawnChart(store: ToolOutputStore, analysisId: string, chartId: string): Promise<DrawnChart | undefined> {
    const kept = unwrapOrThrow(await store.get(analysisId, chartId));
    // The store also holds the long results of other tools.
    if (kept?.toolName !== DRAW_CHART_TOOL_ID) return undefined;
    return parseJsonAs(kept.content, drawnChart);
}

export function createDrawChartTool(deps: DrawChartToolDeps): Tool<DrawChartInput, DrawChartResult> {
    const draw = createDrawCard();
    const drawCanonical = createDrawFigure();
    return defineTool({
        id: DRAW_CHART_TOOL_ID,
        description:
            "Draw a chart for the chat and look at it. The result gives you the picture and a `chartId`. The person sees nothing yet: show the chart with `show_user` (kind=echart, chartId). " +
            "Look for labels that overlap or are cut, for an empty plot, for marks that hide each other, and for a wrong scale. Correct the option and draw again until a person can read it, then show only the last one. " +
            "`missingColumns` names each column of an `encode` that the data does not have: such a chart draws other data than you mean. " +
            "The colors of the app can differ from the picture. " +
            "For a heatmap of a matrix, the intersections of sets, a survival curve, a distribution in each group (violin), a forest plot, an enrichment or marker dot plot, a volcano, MA, Manhattan, QQ, PCA, ROC, or GSEA plot, and flows between stages (sankey), give `figure`: it draws the canonical form, with its risk table, trees, guide lines, or legend. For each other chart, author `spec`. " +
            "For a chart file in a document, use `render_chart` in a script.",
        inputSchema: drawChartInput,
        view: "none",
        describeCall: ({ title }) => title ?? "chart",
        describeResult: (_input, result) => result.outcome,
        execute: async ({ title, spec, dataPath, figure }, ctx): Promise<Result<DrawChartResult, ToolError>> => {
            const readTable = (path: string, columns?: readonly string[]): Promise<Result<TableRows, string>> =>
                readChartTable({ workspaceFs: deps.workspaceFs, session: ctx.session, path, columns, signal: ctx.signal });
            const keep = async (chart: DrawnChart): Promise<string> => {
                const content = JSON.stringify(chart);
                // The order of the members stays, because the members of a row object give its columns in their order.
                const chartId = `chart_${createHash("sha256").update(content).digest("hex").slice(0, 20)}`;
                const { analysisId, threadId } = analysisScopeOf(ctx.session.scope);
                unwrapOrThrow(
                    await deps.toolOutputStore.put({
                        analysisId,
                        ref: chartId,
                        toolName: DRAW_CHART_TOOL_ID,
                        toolCallId: ctx.invocationId,
                        threadId,
                        content,
                        totalLength: content.length,
                    }),
                );
                return chartId;
            };

            if (figure !== undefined) {
                const drawn = await drawFigure(figure, title, { readTable, draw: drawCanonical, signal: ctx.signal });
                if (drawn.isErr()) return refused(drawn.error);
                const { card, png } = drawn.value;
                return withPicture({ outcome: "drawn", chartId: await keep(card), missingColumns: undefined, note: undefined }, png);
            }
            if (spec === undefined) return refused(ONE_FORM);

            const chart = { title, spec, dataPath };
            const { length } = JSON.stringify(chart);
            if (length > TOOL_OUTPUT_KEEP_MAX) {
                return refused(
                    `the option holds ${String(length)} characters, over the limit of ${String(TOOL_OUTPUT_KEEP_MAX)}; put its rows into a CSV file and pass \`dataPath\``,
                );
            }
            // The card gets this option, and the host adds the rows. Thus the layout does not read the rows here either.
            let option = normalizeEchartSpec(spec, { title });
            let dataColumns: string[] | undefined;
            let note: string | undefined;
            if (dataPath !== undefined) {
                const table = await readTable(dataPath);
                if (table.isErr()) return refused(table.error);
                const { columns, rows, totalRows } = table.value;
                dataColumns = columns;
                option = withRows(option, [
                    columns,
                    ...rows.map((row) => columns.map((column) => (Object.hasOwn(row, column) ? (row[column] ?? null) : null))),
                ]);
                if (rows.length < totalRows) note = `The picture shows the first ${String(rows.length)} of ${String(totalRows)} rows.`;
            }

            const picture = await draw(option, CARD_SIZE, ctx.signal);
            if (picture.isErr()) return refused(picture.error);

            const missingColumns = missingColumnsOf(option, dataColumns);
            return withPicture({ outcome: "drawn", chartId: await keep(chart), missingColumns, note }, picture.value);
        },
    });
}

function withPicture(result: DrawChartResult, png: Uint8Array): Result<DrawChartResult, ToolError> {
    return ok(withToolResultImage(result, { base64: Buffer.from(png).toString("base64"), mediaType: "image/png" }));
}

function refused(reason: string): Result<DrawChartResult, ToolError> {
    return ok({ outcome: "refused", reason });
}

/** The option with `source` as the rows of its first dataset, the place where a host puts the rows of the data file. */
function withRows(option: Record<string, unknown>, source: unknown[][]): Record<string, unknown> {
    const [first, ...rest] = isUnknownArray(option.dataset) ? option.dataset : [option.dataset];
    const dataset = { ...parseUnknownRecord(first), source };
    return { ...option, dataset: rest.length === 0 ? dataset : [dataset, ...rest] };
}

/** The names of an `encode` that the one dataset of the option does not have. The runtime draws its default columns for such a name. */
function missingColumnsOf(option: Record<string, unknown>, dataColumns: string[] | undefined): { missing: string[]; columns: string[] } | undefined {
    const datasets = isUnknownArray(option.dataset) ? option.dataset : [option.dataset];
    const dataset = parseUnknownRecord(datasets[0]);
    if (datasets.length !== 1 || dataset === undefined) return undefined;
    const columns = isUnknownArray(dataset.dimensions) ? dataset.dimensions.map(dimensionName) : (dataColumns ?? sourceColumns(dataset));
    if (columns === undefined) return undefined;
    const known = new Set<unknown>(columns);
    const missing = new Set<string>();
    for (const entry of isUnknownArray(option.series) ? option.series : [option.series]) {
        const series = parseUnknownRecord(entry);
        // A series with its own rows or its own dimensions does not read the names of the dataset, and a series by row reads
        // its first column as the names. A model writes `data: null` for none.
        if (series === undefined || isUnknownArray(series.data) || isUnknownArray(series.dimensions) || series.seriesLayoutBy === "row") continue;
        for (const name of Object.values(parseUnknownRecord(series.encode) ?? {}).flat()) {
            if (typeof name === "string" && !known.has(name)) missing.add(name);
        }
    }
    return missing.size === 0 ? undefined : { missing: [...missing], columns: columns.filter((column) => typeof column === "string") };
}

function dimensionName(dimension: unknown): unknown {
    return parseUnknownRecord(dimension)?.name ?? dimension;
}

/** The column names of an inline source: its header row, or the members of its row objects or of its columns object. */
function sourceColumns(dataset: Record<string, unknown>): unknown[] | undefined {
    const { source } = dataset;
    if (!isUnknownArray(source)) {
        const columns = parseUnknownRecord(source);
        return columns === undefined ? undefined : Object.keys(columns);
    }
    const [first] = source;
    if (isUnknownArray(first)) return headerRowCount(dataset, source) === 0 ? [] : first;
    const row = parseUnknownRecord(first);
    return row === undefined ? undefined : Object.keys(row);
}
