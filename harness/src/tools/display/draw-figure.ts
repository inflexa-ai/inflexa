/**
 * The canonical figures of `draw_chart`: the code of the report draws them from the rows of a CSV file.
 *
 * The option of a figure names renderers, and the chart runtime draws nothing and reports nothing for a name that it
 * does not know. Thus the card of a figure is a complete picture, with the option beside it for a client that has the
 * renderers.
 */

import { err, type Result } from "neverthrow";
import { z } from "zod";

import type { ChartBlock } from "../../contracts/report-blocks.js";
import type { ArtifactTableReference } from "../../contracts/report-reference.js";
import { PresentationFigureSchema } from "../../contracts/schemas/chat-parts.js";
import { VIEW_CHARTS } from "../../contracts/view.js";
import { packRows } from "../../lib/packed-rows.js";
import { parseJsonAs } from "../../lib/parse-json.js";
import { TOOL_OUTPUT_KEEP_MAX } from "../../loop/tool-output.js";
import type { FigureCardInput, FigureTable } from "../../report-render/figure-card.js";
import type { DrawFigure } from "../../report-render/picture.js";
import type { TableRows } from "../script/file-tools.js";
import { PICTURE_ROW_LIMIT } from "./chart-table.js";

/** The largest markup that each client shows. */
const MARKUP_MAX_BYTES = 1024 * 1024;

/** The members of each type beside its columns. {@link FIGURE_DESCRIPTION} says one time what they mean, because each request of the chat carries the schema. */
const common = { dataPath: z.string().min(1), labels: z.record(z.string(), z.string().min(1)).optional() };

export const FIGURE_DESCRIPTION =
    "A canonical figure of its field, in place of `spec`. `dataPath` is the analysis-rooted path of a CSV file of at most 20,000 rows, and the other members name its columns. `labels` gives the name that a person reads for a column, for example `Adjusted p-value` for `padj`.";

export const figureInput = z.discriminatedUnion("type", [
    VIEW_CHARTS.heatmap.safeExtend(common),
    VIEW_CHARTS.upset.safeExtend(common),
    VIEW_CHARTS.km.safeExtend(common),
    VIEW_CHARTS.violin.safeExtend(common),
    VIEW_CHARTS.forest.safeExtend(common),
    VIEW_CHARTS.dotplot.safeExtend(common),
    VIEW_CHARTS.volcano.safeExtend(common),
    VIEW_CHARTS.ma.safeExtend(common),
    VIEW_CHARTS.manhattan.safeExtend(common),
    VIEW_CHARTS.qq.safeExtend(common),
    VIEW_CHARTS.pca.safeExtend(common),
    VIEW_CHARTS.roc.safeExtend(common),
    VIEW_CHARTS.gsea.safeExtend(common),
    VIEW_CHARTS.sankey.safeExtend(common),
]);

export type FigureInput = z.infer<typeof figureInput>;

/** The card of a drawn figure, as `draw_chart` keeps it: the picture that the agent saw, and the option of it. */
export const figureCardSchema = z.object({ title: z.string().optional(), markup: z.string(), figure: PresentationFigureSchema.optional() });

export type FigureCard = z.infer<typeof figureCardSchema>;

type ReadTable = (path: string, columns: readonly string[]) => Promise<Result<TableRows, string>>;

/** Draw one figure from its files: the card, and the picture that the agent sees. The error is a sentence for the agent. */
export async function drawFigure(
    figure: FigureInput,
    title: string | undefined,
    { readTable, draw, signal }: { readonly readTable: ReadTable; readonly draw: DrawFigure; readonly signal: AbortSignal | undefined },
): Promise<Result<{ readonly card: FigureCard; readonly png: Uint8Array }, string>> {
    const { type, dataPath, labels, ...members } = figure;
    const { trees, thresholds, ...encoding } = { trees: undefined, thresholds: undefined, ...members };

    const table = await readWhole(
        readTable,
        dataPath,
        Object.values<string | string[] | undefined>(encoding).flatMap((member) => member ?? []),
    );
    if (table.isErr()) return err(table.error);
    const treeTables: { x?: FigureTable; y?: FigureTable } = {};
    const treeBlocks: NonNullable<ChartBlock["trees"]> = {};
    for (const axis of ["x", "y"] as const) {
        const tree = trees?.[axis];
        if (tree === undefined) continue;
        const { dataPath: treePath, ...columns } = tree;
        const rows = await readWhole(readTable, treePath, Object.values(columns));
        if (rows.isErr()) return err(rows.error);
        treeTables[axis] = packRows(rows.value.rows, rows.value.columns);
        treeBlocks[axis] = { binding: unpinned(treePath), ...columns };
    }

    const block: FigureCardInput["block"] = {
        kind: "chart",
        id: "figure",
        binding: { ...unpinned(dataPath), columnLabels: labels },
        chartType: type,
        encoding,
        thresholds,
        trees: trees === undefined ? undefined : treeBlocks,
    };
    const limits = { markupBytes: MARKUP_MAX_BYTES, cardChars: TOOL_OUTPUT_KEEP_MAX };
    const drawn = await draw({ title, block, table: packRows(table.value.rows, table.value.columns), trees: treeTables, limits }, signal);
    return drawn.map(({ card, png }) => ({ card: parseJsonAs(card, figureCardSchema), png }));
}

/** Each row of the file, or a refusal: a density, a count of a set, or a matrix over a part of the rows is wrong. */
async function readWhole(readTable: ReadTable, path: string, columns: readonly string[]): Promise<Result<TableRows, string>> {
    const table = await readTable(path, [...new Set(columns)]);
    if (table.isErr()) return table;
    const { rows, totalRows, note } = table.value;
    if (totalRows === 0) return err(`${path} has no rows`);
    if (totalRows > PICTURE_ROW_LIMIT) {
        return err(`${path} has ${String(totalRows)} rows, over the limit of ${String(PICTURE_ROW_LIMIT)} for a figure; make a smaller CSV with run_script`);
    }
    return rows.length < totalRows ? err(note ?? `${path} did not read to its end`) : table;
}

/** A chat figure pins no file. The derivation reads only the names of the columns from the binding. */
function unpinned(path: string): ArtifactTableReference {
    return { kind: "artifact-table", path, hash: "none:0" };
}
