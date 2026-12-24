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

/** The members of each type. {@link FIGURE_DESCRIPTION} says one time what they mean, because each request of the chat carries the schema. */
const common = { dataPath: column(), labels: z.record(z.string(), z.string().min(1)).optional() };

export const FIGURE_DESCRIPTION =
    "A canonical figure of its field, in place of `spec`. `dataPath` is the analysis-rooted path of a CSV file of at most 20,000 rows, and the other members name its columns. `labels` gives the name that a person reads for a column, for example `Adjusted p-value` for `padj`.";

const significance = z.number().positive().max(1);

const figureTree = z.strictObject({
    dataPath: column("The CSV file of the tree: one row for each edge."),
    parent: column("The parent node."),
    child: column("The child node. A leaf is a category of the axis."),
    height: column("The height of the parent."),
});

const LONE_LIMIT = { message: "Give `low` and `high` together.", path: ["low"] };

function bothLimits({ low, high }: { readonly low?: string | undefined; readonly high?: string | undefined }): boolean {
    return (low === undefined) === (high === undefined);
}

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
        .refine(bothLimits, LONE_LIMIT),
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
    z.strictObject({
        type: z.literal("volcano").describe("One row for each gene."),
        ...common,
        x: column("The effect, for example the log2 fold change."),
        y: column("The p value itself. The figure takes its -log10."),
        label: column("The name of the gene. The ten most significant ones show.").optional(),
        thresholds: z.strictObject({ significance, effect: z.number().positive() }).optional().describe("The cuts of the colors. The default is 0.05 and 1."),
    }),
    z.strictObject({
        type: z.literal("ma").describe("One row for each gene."),
        ...common,
        x: column("The mean, not its logarithm."),
        y: column("The effect."),
        p: column("The p value, which gives the colors.").optional(),
        label: column("The name of the gene, on hover.").optional(),
        thresholds: z.strictObject({ significance }).optional().describe("The cut of the colors. The default is 0.1."),
    }),
    z.strictObject({
        type: z.literal("manhattan").describe("One row for each variant. For a larger table, keep each p under 0.01 and a random sample of the others."),
        ...common,
        x: column("The position along the genome, cumulative over the chromosomes."),
        y: column("The p value itself."),
        group: column("The chromosome."),
        label: column("The name of the variant. The lead of each peak shows.").optional(),
    }),
    z
        .strictObject({
            type: z
                .literal("qq")
                .describe(
                    "One row for each p value. For a larger table, compute the quantiles first, then keep each p under 0.01 and a random sample of the others.",
                ),
            ...common,
            x: column("The expected -log10(p)."),
            y: column("The observed -log10(p)."),
            low: column("The lower limit of the band, with `high`.").optional(),
            high: column().optional(),
        })
        .refine(bothLimits, LONE_LIMIT),
    z.strictObject({
        type: z.literal("pca").describe("One row for each sample."),
        ...common,
        x: column("The first component. Give its share of the variance in `labels`."),
        y: column("The second component."),
        group: column("The color.").optional(),
        shape: column("The symbol, for example the batch.").optional(),
        label: column("The name of the sample. At most 20 samples show it beside the point, and more show it on hover.").optional(),
    }),
    z.strictObject({
        type: z.literal("roc").describe("One row for each cut of each curve."),
        ...common,
        x: column("The false positive rate."),
        y: column("The true positive rate."),
        group: column("The curve. Put the AUC into its name.").optional(),
    }),
    z.strictObject({
        type: z.literal("gsea").describe("One row for each rank of each gene set."),
        ...common,
        x: column("The rank."),
        y: column("The running score."),
        hit: column("1 where the gene is in the set, else 0."),
        metric: column("The ranked metric, equal for each set."),
        group: column("The gene set, at most 8.").optional(),
    }),
    z.strictObject({
        type: z
            .literal("sankey")
            .describe("One row for each flow, for example of patients between two visits. A name is one node, thus put the stage into it."),
        ...common,
        x: column("The source."),
        y: column("The target."),
        value: column("The size."),
        group: column("The color of the flow.").optional(),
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
