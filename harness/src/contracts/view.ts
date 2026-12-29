/**
 * What one tab of the workbench shows, as plain values.
 *
 * The app keeps a `View` as its state, a chat message carries it, and an agent gives one back. Thus it holds no row of
 * the file, no option of a chart, no theme, and no pixel. It names a column as the file does.
 *
 * A member with a default is always present after the parse, and each default is null, false, or empty. Thus a text can
 * leave such a member out, and the parse gives it back. The other defaults are the kind `region` of a region filter of
 * cells, and the plane `axial` of a volume.
 *
 * A strict reader of an earlier version refuses a view with a member that it does not know. Thus a member that joins the
 * contract later has no default: it is absent, and never null, in a view that does not use it.
 *
 * Browser-safe: imports only `zod`, `neverthrow`, and the modules beside it.
 */

import { err, ok, type Result } from "neverthrow";
import { z } from "zod";

import { CHART_ORIENTATIONS, type ChartType } from "./chart-types.js";
import { groupValues, MAX_REGION_CORNERS, MIN_REGION_CORNERS, moreOutlines, outlineCorners, RegionPointSchema, VOLUME_PLANES } from "./file-regions.js";
import {
    boxRule,
    column,
    GeneNamesSchema,
    group,
    isRising,
    lassoRule,
    MAX_FILTER_ITEMS,
    nonEmpty,
    orNull,
    partRange,
    RANGE_ENDS,
    rangeRule,
    valuesRule,
    ViewRegionSchema,
} from "./row-rules.js";

export { isInRange, lassoTest, MAX_FILTER_ITEMS, MAX_LASSO_CORNERS, ViewRegionSchema, type LassoRule, type ViewGroup, type ViewRegion } from "./row-rules.js";

/** The version of the shape. Each holder of a `View` keeps the version beside it: the reference of a message, and the state of an app. */
export const VIEW_VERSION = 1;

/** The names of a selection, of the labels, and of the values of a column. */
export const MAX_VIEW_NAMES = 50;
export const MAX_VIEW_FILTERS = 32;
/** The genes that the table of the cells shows as columns. */
export const MAX_TABLE_GENES = 50;

const id = nonEmpty;
const listOf = <Item extends z.ZodType>(item: Item, most: number): z.ZodDefault<z.ZodArray<Item>> => z.array(item).max(most).default([]);

const significance = z.number().positive().max(1);

const chartTree = z.strictObject({
    dataPath: column("The CSV file of the tree: one row for each edge."),
    parent: column("The parent node."),
    child: column("The child node. A leaf is a category of the axis."),
    height: column("The height of the parent."),
});

const testTable = z
    .strictObject({
        dataPath: column("The table of the tests: a file of a step of a run, with one row for each test."),
        first: column("The first group: a value of `x`, or a value of `group` when the test has a `category`."),
        second: column("The second group."),
        p: column("The p value itself, adjusted when the run adjusted it."),
        category: column("The value of `x` in which the test compares two values of `group`.").optional(),
    })
    .optional()
    .describe("The tests of a run whose p values show over the groups. A filter of the view also picks the tests with its column.");

const LONE_CATEGORY = { message: "A `category` of a test needs the `group` of the chart.", path: ["tests", "category"] };

function categoryHasGroup({
    group,
    tests,
}: {
    readonly group?: string | undefined;
    readonly tests?: { readonly category?: string | undefined } | undefined;
}): boolean {
    return tests?.category === undefined || group !== undefined;
}

const LONE_LIMIT = { message: "Give `low` and `high` together.", path: ["low"] };

function bothLimits({ low, high }: { readonly low?: string | undefined; readonly high?: string | undefined }): boolean {
    return (low === undefined) === (high === undefined);
}

const TWO_COLORS = { message: "Give `group` or `color`, because a chart colors by one column.", path: ["color"] };

function oneColor({ group, color }: { readonly group?: string | undefined; readonly color?: string | undefined }): boolean {
    return group === undefined || color === undefined;
}

/** The columns of the two bars whose parts make one bar. */
const parts = { x: column("The category."), y: column("The value of the part."), group: column() };

const track = { dataPath: column(), start: column(), end: column(), label: column() };

/** Each type of a chart with the columns that it reads. An order of the categories is the order of the rows. */
export const VIEW_CHARTS = {
    heatmap: z.strictObject({
        type: z.literal("heatmap").describe("One row for each cell of the matrix."),
        x: column("For example the sample."),
        y: column("For example the gene."),
        value: column(),
        tracks: z.array(column()).min(1).max(4).optional().describe("Strips over the matrix, for example the condition of a sample."),
        trees: z
            .strictObject({ x: chartTree.optional(), y: chartTree.optional() })
            .refine(({ x, y }) => x !== undefined || y !== undefined, { message: "Give the tree of `x`, of `y`, or both." })
            .optional()
            .describe("The dendrogram of an axis, which orders it."),
    }),
    upset: z.strictObject({
        type: z.literal("upset").describe("One row for each member of each set. The figure counts the intersections."),
        x: column("The member, for example the gene."),
        group: column("The set, at most 12."),
    }),
    km: z
        .strictObject({
            type: z.literal("km").describe("One row for each time of each arm."),
            x: column("The time."),
            y: column("The survival, from 0 to 1."),
            group: column("The arm.").optional(),
            low: column("The lower confidence limit, with `high`.").optional(),
            high: column().optional(),
            censor: column("The count censored at the time.").optional(),
            risk: column("The number at risk, for the risk table.").optional(),
        })
        .refine(bothLimits, LONE_LIMIT),
    violin: z.strictObject({
        type: z.literal("violin").describe("One row for each observation."),
        x: column("The category."),
        y: column("The value."),
        group: column("A split of each category.").optional(),
    }),
    forest: z.strictObject({
        type: z.literal("forest").describe("One row for each term."),
        y: column("The term."),
        x: column("The estimate."),
        low: column(),
        high: column(),
        p: column().optional(),
        size: column("The weight.").optional(),
    }),
    dotplot: z.strictObject({
        type: z.literal("dotplot").describe("One row for each dot."),
        y: column("The category, for example the pathway."),
        x: column("A category or a number, for example the gene ratio."),
        size: column().optional(),
        color: column("A number.").optional(),
        label: column("The name of the dot.").optional(),
    }),
    volcano: z
        .strictObject({
            type: z.literal("volcano").describe("One row for each gene."),
            x: column("The effect, for example the log2 fold change."),
            y: column("The p value itself. The figure takes its -log10."),
            label: column("The name of the gene. The eight most significant ones show.").optional(),
            group: column("The color of a category, in place of the colors of the change.").optional(),
            color: column("A number that colors the points, in place of `group`.").optional(),
            thresholds: z
                .strictObject({ significance, effect: z.number().min(0) })
                .optional()
                .describe("The cuts of the lines, the names, and the colors of the change. The default is 0.05 and 1."),
        })
        .refine(oneColor, TWO_COLORS),
    ma: z.strictObject({
        type: z.literal("ma").describe("One row for each gene."),
        x: column("The mean, not its logarithm."),
        y: column("The effect."),
        p: column("The p value, which gives the colors.").optional(),
        label: column("The name of the gene, on hover.").optional(),
        thresholds: z.strictObject({ significance }).optional().describe("The cut of the colors. The default is 0.1."),
    }),
    manhattan: z.strictObject({
        type: z.literal("manhattan").describe("One row for each variant. For a larger table, keep each p under 0.01 and a random sample of the others."),
        x: column("The position along the genome, cumulative over the chromosomes."),
        y: column("The p value itself."),
        group: column("The chromosome."),
        label: column("The name of the variant. The lead of each peak shows.").optional(),
    }),
    qq: z
        .strictObject({
            type: z
                .literal("qq")
                .describe(
                    "One row for each p value. For a larger table, compute the quantiles first, then keep each p under 0.01 and a random sample of the others.",
                ),
            x: column("The expected -log10(p)."),
            y: column("The observed -log10(p)."),
            low: column("The lower limit of the band, with `high`.").optional(),
            high: column().optional(),
        })
        .refine(bothLimits, LONE_LIMIT),
    pca: z.strictObject({
        type: z.literal("pca").describe("One row for each sample."),
        x: column("The first component. Give its share of the variance in `labels`."),
        y: column("The second component."),
        group: column("The color.").optional(),
        shape: column("The symbol, for example the batch.").optional(),
        label: column("The name of the sample. At most 20 samples show it beside the point, and more show it on hover.").optional(),
    }),
    roc: z.strictObject({
        type: z.literal("roc").describe("One row for each cut of each curve."),
        x: column("The false positive rate."),
        y: column("The true positive rate."),
        group: column("The curve. Put the AUC into its name.").optional(),
    }),
    gsea: z.strictObject({
        type: z.literal("gsea").describe("One row for each rank of each gene set."),
        x: column("The rank."),
        y: column("The running score."),
        hit: column("1 where the gene is in the set, else 0."),
        metric: column("The ranked metric, equal for each set."),
        group: column("The gene set, at most 8.").optional(),
    }),
    sankey: z.strictObject({
        type: z
            .literal("sankey")
            .describe("One row for each flow, for example of patients between two visits. A name is one node, thus put the stage into it."),
        x: column("The source."),
        y: column("The target."),
        value: column("The size."),
        group: column("The color of the flow.").optional(),
    }),
    scatter: z
        .strictObject({
            type: z.literal("scatter").describe("One row for each point."),
            x: column(),
            y: column(),
            group: column("The color of a category.").optional(),
            color: column("A number that colors the points, in place of `group`.").optional(),
            size: column("A number.").optional(),
            label: column("The name of the point.").optional(),
        })
        .refine(oneColor, TWO_COLORS),
    embedding: z
        .strictObject({
            type: z.literal("embedding").describe("One row for each cell, for example of a UMAP."),
            x: column(),
            y: column(),
            group: column("The cluster or the cell type.").optional(),
            color: column("A number that colors the cells, in place of `group`.").optional(),
        })
        .refine(oneColor, TWO_COLORS),
    bar: z
        .strictObject({
            type: z
                .literal("bar")
                .describe("One row for each bar, or one row for each observation: each bar is then the mean of its rows, with the standard deviation."),
            x: column("The category."),
            y: column("The value."),
            group: column("A split of each category.").optional(),
            low: column("The lower end of the error bar, with `high`.").optional(),
            high: column().optional(),
            tests: testTable,
            orientation: z
                .enum(CHART_ORIENTATIONS)
                .optional()
                .describe(
                    "`horizontal` for long names of the categories, for example gene sets: vertical bars cut them. It takes one row for each bar. `x` stays the category, and `y` the value.",
                ),
        })
        .refine(bothLimits, LONE_LIMIT)
        .refine(categoryHasGroup, LONE_CATEGORY)
        .refine(({ orientation, tests }) => orientation !== "horizontal" || tests === undefined, {
            message: "`tests` draw over vertical bars only.",
            path: ["orientation"],
        }),
    line: z.strictObject({
        type: z.literal("line").describe("One row for each point of each line."),
        x: column(),
        y: column(),
        group: column("The line.").optional(),
    }),
    histogram: z.strictObject({
        type: z.literal("histogram").describe("One row for each observation. The chart counts them in bins."),
        x: column("The value."),
        group: column("The color of a category.").optional(),
        arrangement: z
            .enum(["stacked", "overlaid"])
            .optional()
            .describe("The groups in a bin. Use `overlaid` to compare the shapes, and `stacked`, the default, to show the total."),
    }),
    box: z
        .strictObject({
            type: z.literal("box").describe("One row for each observation."),
            x: column("The category."),
            y: column("The value."),
            group: column("A split of each category.").optional(),
            tests: testTable,
        })
        .refine(categoryHasGroup, LONE_CATEGORY),
    pie: z.strictObject({
        type: z.literal("pie").describe("One row for each slice."),
        group: column(),
        value: column(),
        donut: z.boolean().optional(),
    }),
    radar: z.strictObject({
        type: z.literal("radar").describe("One row for each corner of each polygon."),
        x: column("The axis, for example the gene."),
        y: column("The value, on one scale for all axes."),
        group: column("The polygon."),
    }),
    "stacked-bar": z.strictObject({
        type: z.literal("stacked-bar").describe("One row for each part of each bar."),
        ...parts,
    }),
    "normalized-bar": z.strictObject({
        type: z.literal("normalized-bar").describe("The same as `stacked-bar`, with the share of each part."),
        ...parts,
    }),
    oncoprint: z.strictObject({
        type: z.literal("oncoprint").describe("One row for each alteration. A row with an empty `value` is a sample with none."),
        x: column("The sample."),
        y: column("The gene."),
        value: column("The class, for example `Missense_Mutation`."),
        tracks: z.array(column()).min(1).max(4).optional().describe("Strips over the matrix, for example the subtype of a sample."),
        genes: GeneNamesSchema.optional().describe("Use no filter on `y` with it. Default: the 30 most altered."),
    }),
    lollipop: z.strictObject({
        type: z.literal("lollipop").describe("One row for each mutation of one protein."),
        x: column("The position of the amino acid."),
        y: column("The count."),
        group: column("The class of the mutation.").optional(),
        label: column("The change of the protein.").optional(),
        track: z
            .strictObject({ ...track, length: column("The length of the protein.").optional() })
            .optional()
            .describe("The table of the protein domains."),
    }),
    locuszoom: z.strictObject({
        type: z.literal("locuszoom").describe("One row for each variant of one region."),
        x: column("The position in base pairs."),
        y: column("The p value itself."),
        color: column("The r² with the lead variant."),
        label: column("The name of the variant.").optional(),
        metric: column("The recombination rate.").optional(),
        group: column("The chromosome, one for all rows.").optional(),
        track: z.strictObject(track).optional().describe("The table of the genes."),
    }),
    network: z
        .strictObject({
            type: z
                .literal("network")
                .describe("One row for each edge, for example of terms that share genes. A row with an empty `y` gives `size` and the color of the node `x`."),
            x: column(),
            y: column("The other node."),
            value: column("The weight.").optional(),
            size: column().optional(),
            group: column().optional(),
            color: column("A number, in place of `group`.").optional(),
        })
        .refine(oneColor, TWO_COLORS),
    chord: z.strictObject({
        type: z.literal("chord").describe("Flows inside one set, for example signals between cell types. The rows of one pair add up."),
        x: column("The source."),
        y: column("The target."),
        value: column("Without it, a flow counts its rows.").optional(),
    }),
    waterfall: z.strictObject({
        type: z.literal("waterfall").describe("The best response in a trial, one sorted bar for each patient."),
        x: column(),
        y: column("The change in percent."),
        group: column().optional(),
    }),
    swimmer: z.strictObject({
        type: z.literal("swimmer").describe("One row for each period or event of a patient. An empty `high` is an event at `low`."),
        y: column("The patient."),
        low: column("The start."),
        high: column("The end."),
        group: column("The kind of the period or event.").optional(),
        censor: column("1 where the patient goes on after the end, else 0.").optional(),
    }),
    beeswarm: z
        .strictObject({
            type: z.literal("beeswarm").describe("One row for each point, for example each SHAP value."),
            x: column("The value."),
            y: column("The category, for example the feature."),
            group: column().optional(),
            color: column("A number, in place of `group`. For SHAP, the feature value from 0 to 1.").optional(),
            label: column("On hover.").optional(),
        })
        .refine(oneColor, TWO_COLORS),
} satisfies Record<ChartType, z.ZodType>;

const { heatmap, ...others } = VIEW_CHARTS;
export const ViewChartSchema = z.discriminatedUnion("type", [heatmap, ...Object.values(others)]);
export type ViewChart = z.infer<typeof ViewChartSchema>;
export type ViewChartType = ViewChart["type"];

/** The files that a chart reads beside its table. */
export function pathsOfChart(chart: ViewChart | null): string[] {
    const { trees, tests, track } = { trees: undefined, tests: undefined, track: undefined, ...chart };
    return [trees?.x, trees?.y, tests, track].flatMap((file) => (file === undefined ? [] : [file.dataPath]));
}

/**
 * A file that a tab shows. `path` is the path that an agent names, `/{analysisId}/...` or `/project/{indexRootId}/...`, thus it tells
 * whether the file is of the analysis or of the project. `version` is null when the host has none.
 */
const source = z.strictObject({ path: nonEmpty, version: orNull(nonEmpty) });

/** A row by its place in the file, from 0, with the name that proves it, because two rows can have one name. */
export const ViewRowSchema = z.strictObject({ row: z.int().min(0), name: z.string() });
export type ViewRow = z.infer<typeof ViewRowSchema>;

/** The conditions of a number, and of a text. A condition of a text ignores the case. */
export const NUMBER_TESTS = [
    "equals",
    "notEqual",
    "lessThan",
    "lessThanOrEqual",
    "greaterThan",
    "greaterThanOrEqual",
    "absGreaterThan",
    "absLessThan",
] as const;
export const TEXT_TESTS = ["contains", "notContains", "equals", "notEqual", "startsWith", "endsWith"] as const;

/** Whether the filter removes the rows that match, in place of the other rows. */
const exclude = z.boolean().default(false);

/** The conditions of one column. */
const columnFilters = [
    z.strictObject({ kind: z.literal("number"), column: column(), test: z.enum(NUMBER_TESTS), value: z.number() }),
    z.strictObject({ ...partRange, exclude }).refine(isRising, RANGE_ENDS),
    z.strictObject({ kind: z.literal("text"), column: column(), test: z.enum(TEXT_TESTS), value: z.string() }),
    z.strictObject({ kind: z.literal("blank").describe("The rows with no value in the column."), column: column(), exclude }),
    z.strictObject({ kind: z.literal("set"), column: column(), values: z.array(z.string()).min(1).max(MAX_FILTER_ITEMS), group, exclude }),
] as const;

const rowList = { kind: z.literal("rows"), rows: z.array(ViewRowSchema).min(1).max(MAX_FILTER_ITEMS) };
const rowsFilter = z.strictObject({ ...rowList, exclude });

/** One condition of the shown rows. A row shows when it passes each filter. */
export const ViewFilterSchema = z.discriminatedUnion("kind", [
    ...columnFilters,
    rowsFilter,
    z.strictObject({ kind: z.literal("region"), region: ViewRegionSchema, exclude }),
]);
export type ViewFilter = z.infer<typeof ViewFilterSchema>;

const rowRule = z.strictObject({ kind: z.literal("row"), ...ViewRowSchema.shape });
const rowsRule = z.strictObject(rowList);

/** What the person selected. A rule names it, thus a selection of any size has one length. */
export const ViewSelectionRuleSchema = z.discriminatedUnion("kind", [
    boxRule,
    lassoRule,
    rangeRule,
    rowRule,
    rowsRule,
    z.strictObject({ kind: z.literal("cell"), ...ViewRowSchema.shape, column: column() }),
    z.strictObject({ kind: z.literal("column"), column: column() }),
    valuesRule(MAX_VIEW_NAMES),
    z.strictObject({ kind: z.literal("saved"), id, name: nonEmpty }).describe("A saved region of the table."),
]);
export type ViewSelectionRule = z.infer<typeof ViewSelectionRuleSchema>;

/** `count` is null until the app counted the rows of the rule, and `names` holds the first of them. */
const selected = { count: orNull(z.int().min(0)), names: listOf(z.string(), MAX_VIEW_NAMES) };

/** The rows of the file that the app read. `of` is null when nobody counted them. The selection holds no row past the read ones. */
const partlyRead = orNull(z.strictObject({ rows: z.int().min(0), of: orNull(z.int().min(0)) })).describe(
    "Null means that the app read the whole table. Else the count and the names come from the first `rows` of the `of` rows only.",
);

export const ViewSelectionSchema = z.strictObject({ rule: ViewSelectionRuleSchema, ...selected, read: partlyRead });
export type ViewSelection = z.infer<typeof ViewSelectionSchema>;

/** The limits in the numbers that the axis shows, or null for the limits of the data. `log` is for an axis that the chart does not draw as a logarithm itself. */
const axis = z
    .strictObject({ min: orNull(z.number()), max: orNull(z.number()), log: z.boolean().default(false) })
    .refine(({ min, max }) => min === null || max === null || min < max, { message: "`min` is less than `max`.", path: ["min"] })
    .prefault({});

const opacity = orNull(z.number().min(0).max(1));
/** The radius of a point in CSS pixels. */
const pointSize = orNull(z.number().positive().max(20));
/** The groups that the legend hides. Null names the rows with no group, because a group can have an empty name. */
const hiddenGroups = listOf(z.string().nullable(), MAX_FILTER_ITEMS);

/** Each null is the value of the chart itself. */
const look = z
    .strictObject({
        opacity,
        pointSize,
        textSize: orNull(z.enum(["small", "medium", "large"])),
        hideGrid: z.boolean().default(false),
        hideGuides: z.boolean().default(false).describe("The lines of the cut-offs."),
        samples: orNull(z.boolean()).describe("One point for each row over the bars of means or the boxes."),
        hiddenGroups,
    })
    .prefault({});

const form = orNull(z.enum(["chart", "both", "table"])).describe("Null lets the app pick.");

const tableState = z
    .strictObject({
        sort: listOf(z.strictObject({ column: column(), descending: z.boolean().default(false) }), 8).describe(
            "The first key first. A `bar` chart sorts by its own columns.",
        ),
        hidden: listOf(column(), 1_000).describe("The hidden columns."),
        search: orNull(nonEmpty),
    })
    .prefault({});

const pair = z.tuple([z.number(), z.number()]);
const lowToHigh = pair.refine(([low, high]) => low < high, { message: "The low end is less than the high end." });

/** The zoomed part of a chart of points. It is apart from the limits of `axes`, which a person typed and which stay when the zoom ends. */
const chartCamera = orNull(z.strictObject({ x: lowToHigh, y: lowToHigh })).describe(
    "The part of the chart that shows, in the unit of the limits of the axes. Null shows the whole chart.",
);

const hideRegions = z.boolean().default(false).describe("The saved regions on the content.");

const saved = orNull(z.strictObject({ id, name: nonEmpty })).describe("The saved region that the shape shows. Null is a shape that nobody saved.");

/** A place on one map of cells, in the values of its axes. */
const cellRegion = z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("box"), x: pair, y: pair, saved }),
    z.strictObject({ kind: z.literal("lasso"), corners: outlineCorners, moreOutlines, saved }),
]);

export const ImageRegionSchema = z.union([z.strictObject({ x: pair, y: pair, saved }), z.strictObject({ corners: outlineCorners, moreOutlines, saved })]);

/** The cells of whole groups, on each map. The filter `set` with the same column and values keeps the same cells. */
const groupsRule = z.strictObject({ kind: z.literal("groups"), column: column(), values: groupValues, saved });

const volumeRegion = z.strictObject({
    corners: z.array(RegionPointSchema).min(MIN_REGION_CORNERS).max(MAX_REGION_CORNERS),
    through: orNull(RegionPointSchema).describe("A point on the last slice of the region. Null is one slice."),
    saved,
});

/** The conditions of cells that name no single cell. A condition with no kind is a region. */
const cellConditions = [
    z.strictObject({
        kind: z.literal("region").optional().default("region"),
        region: cellRegion,
        map: nonEmpty.describe("The map of the region, because the filter stays when another map shows."),
        exclude,
    }),
    ...columnFilters,
] as const;
/** A shape on two columns of any file with rows, for example a gate of a cytometer. A table draws the same shapes. */
const planeCondition = z.strictObject({ kind: z.literal("region"), region: ViewRegionSchema, exclude });
/** The conditions that name no single row. A region with a `map` is of a file of cells. */
export const RowConditionSchema = z.union([z.discriminatedUnion("kind", cellConditions), planeCondition]);
export type RowCondition = z.infer<typeof RowConditionSchema>;

/** One condition of the shown cells. */
const cellFilter = z.discriminatedUnion("kind", [...cellConditions, rowsFilter]);

export const STRUCTURE_COLORINGS = ["secondary", "confidence", "chain"] as const;
export const ResiduesSchema = z.strictObject({ chain: z.string(), start: z.int(), end: z.int() });

const GENOME_TRACKS = ["genes", "coverage", "reads", "variants"] as const;

const labelPoints = listOf(ViewRowSchema, MAX_VIEW_NAMES).describe("The points that show their name beside them.");

const CELL_COLUMN = "A column is one of the cells, else the names of the cells (the name of the index in the file, or `cell`), else the gene of that name.";

export const ViewSchema = z.discriminatedUnion("kind", [
    z.strictObject({
        kind: z.literal("table"),
        source,
        sheet: orNull(nonEmpty).describe("The name of the sheet of a workbook. Null is its first sheet."),
        form,
        chart: orNull(ViewChartSchema).describe("Null lets the app pick the chart from the columns."),
        axes: z.strictObject({ x: axis, y: axis }).prefault({}),
        hideRegions: z.boolean().optional().describe("The saved regions on the chart."),
        camera: chartCamera,
        filters: listOf(ViewFilterSchema, MAX_VIEW_FILTERS),
        table: tableState,
        labels: z
            .strictObject({
                top: orNull(z.int().min(0).max(MAX_VIEW_NAMES)).describe("The count of the names that the chart picks. Null is the count of the chart."),
                points: labelPoints,
            })
            .prefault({}),
        selection: orNull(ViewSelectionSchema),
        look,
        columnNames: listOf(z.strictObject({ column: column(), name: nonEmpty }), 1_000).describe("The name that a person reads for a column."),
    }),
    z.strictObject({
        kind: z.literal("file"),
        source,
        place: orNull(
            z.discriminatedUnion("kind", [
                z.strictObject({ kind: z.literal("page"), page: z.int().min(1) }),
                z.strictObject({ kind: z.literal("line"), line: z.int().min(1) }),
                z
                    .strictObject({ kind: z.literal("cells"), from: z.int().min(1), to: z.int().min(1) })
                    .refine(isRising, RANGE_ENDS)
                    .describe("The cells of a notebook by their place in the file, not by their execution count."),
            ]),
        ),
        hideCode: z.boolean().default(false).describe("The code of a notebook."),
    }),
    z.strictObject({ kind: z.literal("run"), runId: id, stepId: orNull(id) }),
    z.strictObject({ kind: z.literal("plan"), planId: id }),
    z.strictObject({ kind: z.literal("report"), threadId: id }),
    z.strictObject({ kind: z.literal("agent"), threadId: id }),
    z.strictObject({
        kind: z.literal("cells"),
        source,
        form,
        map: orNull(nonEmpty).describe("The name of the map, for example of a UMAP."),
        color: orNull(
            z.discriminatedUnion("by", [
                z.strictObject({ by: z.literal("column"), column: column() }),
                z.strictObject({
                    by: z.literal("genes"),
                    genes: z.array(nonEmpty).min(1).max(3),
                    average: z.boolean().default(false).describe("One color for the mean of the genes, in place of one color for each gene."),
                }),
            ]),
        ),
        range: orNull(pair).describe("The values at the two ends of the color scale."),
        split: orNull(column("One map for each value of the column.")),
        opacity,
        pointSize,
        hiddenGroups,
        hideNames: z.boolean().default(false).describe("The names of the groups on the map."),
        hideRegions,
        camera: chartCamera,
        labels: z.strictObject({ points: labelPoints }).prefault({}),
        filters: listOf(cellFilter, MAX_VIEW_FILTERS).describe(CELL_COLUMN),
        table: tableState.describe(CELL_COLUMN),
        genes: listOf(nonEmpty, MAX_TABLE_GENES).describe("The genes that the table shows as columns."),
        selection: orNull(
            z.strictObject({
                rule: z
                    .discriminatedUnion("kind", [...cellRegion.options, groupsRule, rowRule, rowsRule])
                    .describe("A region of the shown map, whole groups of cells, or rows of the table."),
                ...selected,
            }),
        ),
    }),
    z.strictObject({
        kind: z.literal("image"),
        source,
        image: orNull(nonEmpty).describe("The name of the image in the file. Null is its first image."),
        plane: orNull(z.int().min(0)),
        time: orNull(z.int().min(0)),
        channels: orNull(z.array(z.int().min(0)).max(8)).describe("The shown channels."),
        ranges: listOf(z.strictObject({ channel: z.string(), range: pair }), 64),
        // oxlint-disable-next-line eslint-js/no-restricted-syntax -- zod has no schema for a color, and each side that draws takes this one form.
        colors: listOf(z.strictObject({ channel: z.string(), color: z.string().regex(/^#[0-9a-f]{6}$/) }), 64),
        camera: orNull(z.strictObject({ center: pair, zoom: z.number().positive() })).describe(
            "The middle in pixels of the full image, and the pixels of the screen for each pixel of the full image. Null shows the whole image.",
        ),
        hideRegions,
        region: orNull(ImageRegionSchema).describe("The selected rectangle or free shape of the shown image, in pixels of the full image."),
    }),
    z.strictObject({
        kind: z.literal("volume"),
        source,
        plane: z.enum(VOLUME_PLANES).default("axial"),
        place: orNull(z.tuple([z.number(), z.number(), z.number()])).describe("The point of the three planes, in mm."),
        slice: orNull(z.int().min(0)).describe(
            "From 0, as the slider counts: along the shown plane from the left, the back, or the feet of the patient, or in the order of the series for tilted and uneven slices. `place` wins over it. Null of both is the middle.",
        ),
        camera: orNull(z.strictObject({ center: pair, zoom: z.number().positive() })).describe(
            "The middle in mm of the shown plane, and the pixels of the screen for each mm. Null shows the whole slice.",
        ),
        window: orNull(pair),
        hideRegions,
        region: orNull(volumeRegion).describe("The selected shape on one slice of `plane`: x, y, and z of each corner in mm in RAS."),
    }),
    z.strictObject({
        kind: z.literal("genome"),
        source,
        locus: orNull(nonEmpty).describe("For example `chr17:7,661,779-7,687,550`."),
        hiddenTracks: listOf(z.enum(GENOME_TRACKS), GENOME_TRACKS.length),
    }),
    z.strictObject({
        kind: z.literal("structure"),
        source,
        coloring: orNull(z.enum(STRUCTURE_COLORINGS)),
        residues: orNull(ResiduesSchema),
    }),
]);
export type View = z.infer<typeof ViewSchema>;
/** A `View` as an agent or a link writes it: a member with a default can be absent. */
export type ViewInput = z.input<typeof ViewSchema>;
export type ViewOf<Kind extends View["kind"]> = Extract<View, { kind: Kind }>;

/** A view of a file. */
export type FileView = Extract<View, { source: unknown }>;

export const FileViewSchema: z.ZodType<FileView> = ViewSchema.transform((view, ctx): FileView => {
    if ("source" in view) return view;
    ctx.addIssue({ code: "custom", message: "The view shows no file." });
    return z.NEVER;
});

type MemberOf<Kind extends FileView["kind"]> = Exclude<keyof ViewOf<Kind>, "kind" | "source">;

/** How the agent learns the value: `drawn`, the content reports the value that shows, also for a null of the state, or `held`, the state goes as it is. */
type MemberRead = "drawn" | "held";
/** Who changes the member: the agent with a `ViewUpdate`, or only the person. */
type MemberSetter = "agent" | "person";

const held = { read: "held", set: "agent" } as const;
const drawn = { read: "drawn", set: "agent" } as const;
const ofPerson = { read: "held", set: "person" } as const;

/** The decision for each member of each view of a file: how the agent reads it, and what sets it. A member with no decision does not compile. */
export const VIEW_MEMBERS = {
    table: {
        sheet: drawn,
        form: drawn,
        chart: drawn,
        axes: held,
        hideRegions: held,
        camera: held,
        filters: held,
        table: held,
        labels: held,
        selection: ofPerson,
        look: held,
        columnNames: held,
    },
    file: { place: held, hideCode: held },
    cells: {
        form: drawn,
        map: drawn,
        color: drawn,
        range: held,
        split: held,
        opacity: held,
        pointSize: held,
        hiddenGroups: held,
        hideNames: held,
        hideRegions: held,
        camera: held,
        labels: drawn,
        filters: drawn,
        table: held,
        genes: held,
        selection: ofPerson,
    },
    image: {
        image: drawn,
        plane: drawn,
        time: drawn,
        channels: drawn,
        ranges: drawn,
        colors: drawn,
        camera: held,
        hideRegions: held,
        region: ofPerson,
    },
    volume: {
        plane: held,
        place: held,
        slice: drawn,
        camera: held,
        window: drawn,
        hideRegions: held,
        region: ofPerson,
    },
    genome: { locus: held, hiddenTracks: held },
    structure: { coloring: held, residues: held },
} as const satisfies { readonly [Kind in FileView["kind"]]: Readonly<Record<MemberOf<Kind>, { readonly read: MemberRead; readonly set: MemberSetter }>> };

type AgentMember<Kind extends FileView["kind"]> = {
    [Member in MemberOf<Kind>]: (typeof VIEW_MEMBERS)[Kind] extends Readonly<Record<Member, { readonly set: "agent" }>> ? Member : never;
}[MemberOf<Kind>];

/** A group of members, for example `look`, is an object that is always there. Each other object can be null, and it is one value. */
type UpdateOf<Value> = null extends Value
    ? Value
    : Value extends readonly unknown[]
      ? Value
      : Value extends object
        ? { [Member in keyof Value]?: UpdateOf<Value[Member]> }
        : Value;

/** The members of a view that the agent named. A group merges member by member, and each other member is a whole value. */
export type ViewUpdate<Kind extends FileView["kind"]> = [AgentMember<Kind>] extends [never]
    ? Record<string, never>
    : { [Member in AgentMember<Kind>]?: UpdateOf<ViewOf<Kind>[Member]> };

/** The members of a group. The prefault of a schema marks one, and a value with a default of its own is no group. */
function groupOf(schema: unknown): z.core.$ZodShape | undefined {
    const inner = schema instanceof z.ZodPrefault ? schema.unwrap() : undefined;
    return inner instanceof z.ZodObject ? inner.shape : undefined;
}

/** The schema of a member with no default, because a default would name a member that the agent did not name. */
function withoutDefault(schema: z.core.$ZodType): z.core.$ZodType {
    return schema instanceof z.ZodDefault ? withoutDefault(schema.unwrap()) : schema;
}

function updateSchemaOf(shape: z.core.$ZodShape): z.ZodObject {
    const members = Object.entries(shape).map(([name, schema]) => {
        const group = groupOf(schema);
        const member = z.optional(group === undefined ? withoutDefault(schema) : updateSchemaOf(group));
        const description = z.globalRegistry.get(schema)?.description;
        return [name, description === undefined ? member : member.describe(description)] as const;
    });
    return z.strictObject(Object.fromEntries(members));
}

const viewShapes = new Map<View["kind"], z.core.$ZodShape>(ViewSchema.options.map(({ shape }) => [shape.kind.value, shape]));

function shapeOf(kind: FileView["kind"]): z.core.$ZodShape {
    const shape = viewShapes.get(kind);
    if (shape === undefined) throw new Error(`no view of the kind ${kind}`);
    return shape;
}

function agentSchemaOf(kind: FileView["kind"]): z.ZodObject {
    const ofAgent = Object.entries<{ readonly set: MemberSetter }>(VIEW_MEMBERS[kind]).flatMap(([member, { set }]) => (set === "agent" ? [member] : []));
    const shape = shapeOf(kind);
    return updateSchemaOf(Object.fromEntries(Object.entries(shape).filter(([member]) => ofAgent.includes(member))));
}

/** The strict schema of the update of each kind, with no default in it. */
export const ViewUpdateSchemas: Readonly<Record<FileView["kind"], z.ZodObject>> = {
    table: agentSchemaOf("table"),
    file: agentSchemaOf("file"),
    cells: agentSchemaOf("cells"),
    image: agentSchemaOf("image"),
    volume: agentSchemaOf("volume"),
    genome: agentSchemaOf("genome"),
    structure: agentSchemaOf("structure"),
};

const MembersSchema = z.looseObject({});

function merged(shape: z.core.$ZodShape, value: object, update: object): object {
    const changes: [string, unknown][] = Object.entries(update);
    const members = new Map<string, unknown>(Object.entries(value));
    for (const [name, change] of changes) {
        const group = groupOf(shape[name]);
        const [before, next] = [members.get(name), change].map((one) => (group === undefined ? undefined : MembersSchema.safeParse(one).data));
        members.set(name, group !== undefined && before !== undefined && next !== undefined ? merged(group, before, next) : change);
    }
    return Object.fromEntries(members);
}

/** One update of a view of the kind, with another one over it. */
export function updateWith(kind: FileView["kind"], update: object, over: object): object {
    return merged(shapeOf(kind), update, over);
}

/** The view with an update over it, as `ViewUpdateSchemas` reads one. The error names what does not go together. */
export function viewWith(view: FileView, update: object): Result<FileView, string> {
    const parsed = FileViewSchema.safeParse(merged(shapeOf(view.kind), view, update));
    return parsed.success ? ok(parsed.data) : err(parsed.error.issues.map(({ path, message }) => `${path.join(".")}: ${message}`).join("; "));
}

/**
 * What a card shows beside the chat. With an `update`, the agent shows it now: the app puts the update over the view of
 * the file that is open, else it opens `view`. With none, the person opens `view` from the card. The view holds no
 * selection, because that belongs to the person.
 */
export type LiveView = {
    [Kind in FileView["kind"]]: { version: typeof VIEW_VERSION; view: ViewOf<Kind>; update?: ViewUpdate<Kind> };
}[FileView["kind"]];

export const LiveViewSchema: z.ZodType<LiveView> = z
    // oxlint-disable-next-line @inflexa-ai/no-empty-schema -- the kind of the view picks the schema of its update, and a bad update reads as absent.
    .object({ version: z.literal(VIEW_VERSION), view: FileViewSchema, update: z.unknown().optional() })
    .transform(({ version, view, update }): LiveView => {
        const read = ViewUpdateSchemas[view.kind].safeParse(update);
        const isWhole = read.success && viewWith(view, read.data).isOk();
        // SAFETY: `ViewUpdateSchemas` gives the schema of the kind of this view, thus the update belongs to it.
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the reason is in the comment above
        return (isWhole ? { version, view, update: read.data } : { version, view }) as LiveView;
    });
