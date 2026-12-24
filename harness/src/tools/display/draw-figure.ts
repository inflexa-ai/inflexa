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
import { packRows } from "../../lib/packed-rows.js";
import { parseJsonAs } from "../../lib/parse-json.js";
import { TOOL_OUTPUT_KEEP_MAX } from "../../loop/tool-output.js";
import type { FigureCardInput, FigureTable } from "../../report-render/figure-card.js";
import type { DrawFigure } from "../../report-render/picture.js";
import type { TableRows } from "../script/file-tools.js";
import { PICTURE_ROW_LIMIT } from "./chart-table.js";

/** The largest markup that each client shows. */
const MARKUP_MAX_BYTES = 1024 * 1024;

/** A column by its name. The order of the rows gives the order of the categories, thus no channel names a sort. */
const column = (text?: string): z.ZodString => (text === undefined ? z.string().min(1) : z.string().min(1).describe(text));

const common = {
    dataPath: column("Analysis-rooted path of the CSV file, at most 20,000 rows. The other members name its columns."),
    labels: z
        .record(z.string(), z.string().min(1))
        .optional()
        .describe("The name that a person reads for a column, for example `Adjusted p-value` for `padj`."),
};

const figureTree = z.strictObject({
    dataPath: column("The CSV file of the tree: one row for each edge."),
    parent: column("The parent node."),
    child: column("The child node. A leaf is a category of the axis."),
    height: column("The height of the parent."),
});

export const figureInput = z.discriminatedUnion("type", [
    z.strictObject({
        type: z.literal("heatmap").describe("One row for each cell of the matrix."),
        ...common,
        x: column("For example the sample."),
        y: column("For example the gene."),
        value: column(),
        tracks: z.array(column()).min(1).max(4).optional().describe("Strips over the matrix, for example the condition of a sample."),
        trees: z
            .strictObject({ x: figureTree.optional(), y: figureTree.optional() })
            .refine(({ x, y }) => x !== undefined || y !== undefined, { message: "Give the tree of `x`, of `y`, or both." })
            .optional()
            .describe("The dendrogram of an axis, which orders it."),
    }),
    z.strictObject({
        type: z.literal("upset").describe("One row for each member of each set. The figure counts the intersections."),
        ...common,
        x: column("The member, for example the gene."),
        group: column("The set, at most 12."),
    }),
    z
        .strictObject({
            type: z.literal("km").describe("One row for each time of each arm."),
            ...common,
            x: column("The time."),
            y: column("The survival, from 0 to 1."),
            group: column("The arm.").optional(),
            low: column("The lower confidence limit, with `high`.").optional(),
            high: column().optional(),
            censor: column("The count censored at the time.").optional(),
            risk: column("The number at risk, for the risk table.").optional(),
        })
        .refine(({ low, high }) => (low === undefined) === (high === undefined), { message: "Give `low` and `high` together.", path: ["low"] }),
    z.strictObject({
        type: z.literal("violin").describe("One row for each observation."),
        ...common,
        x: column("The category."),
        y: column("The value."),
        group: column("A split of each category.").optional(),
    }),
    z.strictObject({
        type: z.literal("forest").describe("One row for each term."),
        ...common,
        y: column("The term."),
        x: column("The estimate."),
        low: column(),
        high: column(),
        p: column().optional(),
        size: column("The weight.").optional(),
    }),
    z.strictObject({
        type: z.literal("dotplot").describe("One row for each dot."),
        ...common,
        y: column("The category, for example the pathway."),
        x: column("A category or a number, for example the gene ratio."),
        size: column().optional(),
        color: column("A number.").optional(),
        label: column("The name of the dot.").optional(),
    }),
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
    const { trees, ...encoding } = { trees: undefined, ...members };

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
