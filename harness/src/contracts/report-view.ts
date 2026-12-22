/**
 * The report view: one JSON value that holds everything a renderer needs to show a report.
 *
 * The harness builds the view from the block document and the pinned evidence. A renderer reads the view alone:
 * it resolves no reference, it opens no file, and it derives no chart. The view of a recorded version is saved
 * with the version, thus a source that changes later does not change a recorded report.
 *
 * The module imports `zod` and the sibling contracts only, thus a browser validates a view with the same schema.
 */

import { z } from "zod";

import { ReportDocumentSchema } from "./report-blocks.js";
import { ReferenceSchema } from "./report-reference.js";

/**
 * How the number format prints the cells of one column. `formatTableCell` in `report-render/number-format.ts`
 * reads it.
 */
export const NumberKindSchema = z.enum(["scientific", "compact", "compact-scientific", "identifier", "below-resolution"]);

const ReportViewColumnSchema = z.strictObject({
    name: z.string().describe("The raw column name of the artifact."),
    label: z.string().describe("The header text."),
    kind: NumberKindSchema,
    filter: z.enum(["number", "text"]).describe("The filter that fits the column: a magnitude or a name."),
    bound: z.number().optional().describe("The smallest positive value of the column, where the column holds a zero. A stored zero prints as below it."),
});

/** One printed number: the short form, and the full digits where the short form hides one. */
const ReportViewMetricSchema = z.strictObject({
    type: z.literal("metric"),
    text: z.string(),
    full: z.string().optional(),
});

/**
 * The rows that a table shows, one array for each row in the order of `columns`. A cell that the artifact does not
 * hold is `null`. `total` is the row count of the artifact, thus `rows.length < total` means that the view was cut.
 */
const ReportViewTableSchema = z.strictObject({
    type: z.literal("table"),
    columns: z.array(ReportViewColumnSchema),
    rows: z.array(z.array(z.union([z.string(), z.number(), z.null()]))),
    total: z.number().int().nonnegative(),
});

/**
 * One chart, ready to draw. `option` is the option of the chart runtime with each point that the chart draws, and it
 * holds data only: a custom series and an axis formatter are names, which `report-render/chart-draw.ts` binds.
 * `heightPx` is the height of the chart body, and `widthPx` is the width of a figure that draws a block of a fixed size.
 */
const ReportViewChartSchema = z.strictObject({
    type: z.literal("chart"),
    // oxlint-disable-next-line @inflexa-ai/no-empty-schema -- the chart runtime owns the shape of its option
    option: z.record(z.string(), z.unknown()),
    heightPx: z.number().positive(),
    widthPx: z.number().positive().optional(),
});

/** One image, as a data URL of the pinned bytes. */
const ReportViewFigureSchema = z.strictObject({
    type: z.literal("figure"),
    src: z.string().startsWith("data:image/"),
});

export const ReportViewValueSchema = z.discriminatedUnion("type", [
    ReportViewMetricSchema,
    ReportViewTableSchema,
    ReportViewChartSchema,
    ReportViewFigureSchema,
]);

/** The script that made a derived table, and the pinned files that it read. */
const ReportViewDerivationSchema = z.strictObject({
    script: z.string(),
    scriptName: z
        .string()
        .optional()
        .describe("One short line that says what the script does, for example 'Top 20 genes by padj'. Its author can leave it out."),
    scriptHash: z.string(),
    sources: z.array(z.strictObject({ path: z.string(), hash: z.string() })),
});

/**
 * One entry of the reference list. `derivation` is present when a script of the session made the referenced table. `step` is
 * the step of the run that made the referenced file, and it is absent where the pinned evidence holds no name for that step.
 */
const ReportViewSourceSchema = z.strictObject({
    reference: ReferenceSchema,
    step: z.strictObject({ id: z.string(), name: z.string() }).optional(),
    derivation: ReportViewDerivationSchema.optional(),
});

/** The bibliography of one citation. */
const ReportViewCitationSchema = z.strictObject({
    citation: z.string(),
    description: z.string().optional(),
});

/**
 * A record keyed by the block id. A block can have the id `__proto__`, and `z.record` drops that key with no error. Thus
 * the parse reads the own entries, and `Object.fromEntries` writes each one as an own entry.
 */
function blockRecord<T>(entry: z.ZodType<T>): z.ZodType<Record<string, T>> {
    return z
        .custom<object>((value) => value === Object(value) && !Array.isArray(value), "The value must be a record.")
        .transform((record) => Object.entries(record).map(([blockId, value]: [string, unknown]) => ({ blockId, value })))
        .pipe(z.array(z.object({ blockId: z.string(), value: entry })))
        .transform((entries) => Object.fromEntries(entries.map(({ blockId, value }) => [blockId, value])));
}

export const ReportViewSchema = z.strictObject({
    version: z.literal(1),
    document: ReportDocumentSchema,
    /** The value of each metric, table, chart, and figure block, keyed by the block id. */
    values: blockRecord(ReportViewValueSchema),
    /** The bibliography, keyed by the citation key, for example `pmid:12345`. A key with no record prints as the key. */
    citations: z.record(z.string(), ReportViewCitationSchema),
    /** The reference list. The marker of an entry is its place in the list plus one. */
    sources: z.array(ReportViewSourceSchema),
    /** The markers of each block that binds evidence, keyed by the block id, in the order that the block shows them. */
    markers: blockRecord(z.array(z.number().int().positive())),
});

export type NumberKind = z.infer<typeof NumberKindSchema>;
export type ReportViewColumn = z.infer<typeof ReportViewColumnSchema>;
export type ReportViewMetric = z.infer<typeof ReportViewMetricSchema>;
export type ReportViewTable = z.infer<typeof ReportViewTableSchema>;
export type ReportViewChart = z.infer<typeof ReportViewChartSchema>;
export type ReportViewFigure = z.infer<typeof ReportViewFigureSchema>;
export type ReportViewValue = z.infer<typeof ReportViewValueSchema>;
export type ReportViewSource = z.infer<typeof ReportViewSourceSchema>;
export type ReportView = z.infer<typeof ReportViewSchema>;
