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
 * Browser-safe: imports only `zod` and the modules beside it.
 */

import { z } from "zod";

import { MAX_REGION_CORNERS, MIN_REGION_CORNERS, RegionPointSchema, VOLUME_PLANES } from "./file-regions.js";

/** The version of the shape. Each holder of a `View` keeps the version beside it: the reference of a message, and the state of an app. */
export const VIEW_VERSION = 1;

/** The names of a selection, of the labels, and of the values of a column. */
export const MAX_VIEW_NAMES = 50;
/** The rows that one filter names, and the values of one filter. */
export const MAX_FILTER_ITEMS = 100;
export const MAX_VIEW_FILTERS = 32;
export const MAX_LASSO_CORNERS = 64;
/** The genes that the table of the cells shows as columns. */
const MAX_TABLE_GENES = 50;

const column = (text?: string): z.ZodString => (text === undefined ? z.string().min(1) : z.string().min(1).describe(text));
const id = z.string().min(1);
const orNull = <Schema extends z.ZodType>(schema: Schema): z.ZodDefault<z.ZodNullable<Schema>> => schema.nullable().default(null);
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
    .describe("The tests of a run whose p values show over the groups. A filter of the view also picks the tests, by the column of the same name.");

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
        })
        .refine(bothLimits, LONE_LIMIT)
        .refine(categoryHasGroup, LONE_CATEGORY),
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
};

export const ViewChartSchema = z.discriminatedUnion("type", [
    VIEW_CHARTS.heatmap,
    VIEW_CHARTS.upset,
    VIEW_CHARTS.km,
    VIEW_CHARTS.violin,
    VIEW_CHARTS.forest,
    VIEW_CHARTS.dotplot,
    VIEW_CHARTS.volcano,
    VIEW_CHARTS.ma,
    VIEW_CHARTS.manhattan,
    VIEW_CHARTS.qq,
    VIEW_CHARTS.pca,
    VIEW_CHARTS.roc,
    VIEW_CHARTS.gsea,
    VIEW_CHARTS.sankey,
    VIEW_CHARTS.scatter,
    VIEW_CHARTS.embedding,
    VIEW_CHARTS.bar,
    VIEW_CHARTS.line,
    VIEW_CHARTS.histogram,
    VIEW_CHARTS.box,
]);
export type ViewChart = z.infer<typeof ViewChartSchema>;
export type ViewChartType = ViewChart["type"];

/**
 * A file that a tab shows. `path` is the path that an agent names, `/{analysisId}/...` or `/project/{indexRootId}/...`, thus it tells
 * whether the file is of the analysis or of the project. `version` is null when the host has none.
 */
const source = z.strictObject({ path: z.string().min(1), version: orNull(z.string().min(1)) });

/** A row by its place in the file, from 0, with the name that proves it, because two rows can have one name. */
export const ViewRowSchema = z.strictObject({ row: z.int().min(0), name: z.string() });
export type ViewRow = z.infer<typeof ViewRowSchema>;

const corner = z.tuple([z.number(), z.number()]);
const lassoCorners = z.array(corner).min(3).max(MAX_LASSO_CORNERS);

const RANGE_ENDS = { message: "`from` is at most `to`.", path: ["from"] };
const isRising = ({ from, to }: { readonly from: number; readonly to: number }): boolean => from <= to;
const rangeMembers = { column: column(), from: z.number(), to: z.number() };
const columnRange = z.strictObject(rangeMembers).refine(isRising, RANGE_ENDS);
/** Absent and not null, thus a rule with no group keeps the members of a filter with no group. */
const group = z
    .strictObject({ column: column(), value: z.string().nullable().describe("Null is the rows with no value.") })
    .optional()
    .describe("Only the rows of one group of the chart, for example of one segment of a bar.");
const partRange = { kind: z.literal("range").describe("The numbers from one end to the other, with both ends."), ...rangeMembers, group };
const rangeRule = z.strictObject(partRange).refine(isRising, RANGE_ENDS);

/** The rows whose numbers in two columns are in both ranges, with the ends in them. The numbers are the ones of the columns, also where the axis draws a logarithm. */
const boxRule = z.strictObject({ kind: z.literal("box"), x: columnRange, y: columnRange });

/** An axis on which a person drew a lasso, because the rows inside it must stay the same when the chart takes other axes. */
const lassoAxis = z.strictObject({
    column: column(),
    log: z.boolean().default(false).describe("Whether the axis draws the logarithm, as a volcano plot does for the p value."),
    zero: orNull(z.number().positive()).describe("The value at whose place a logarithm draws a 0. Null is no place."),
});

/** The rows inside a line around them. A corner holds the numbers of the two columns, and the line between two corners is straight on the axes of the rule. */
const lassoRule = z.strictObject({ kind: z.literal("lasso"), x: lassoAxis, y: lassoAxis, corners: lassoCorners });

export const ViewRegionSchema = z.discriminatedUnion("kind", [boxRule, lassoRule]);
export type ViewRegion = z.infer<typeof ViewRegionSchema>;
export type LassoRule = Extract<ViewRegion, { kind: "lasso" }>;

/** The test of a point, in the numbers of the two columns. A missing value is `NaN`, and it is in no lasso. */
export function lassoTest(rule: LassoRule): (x: number, y: number) => boolean {
    const xOf = placeOn(rule.x);
    const yOf = placeOn(rule.y);
    const corners = rule.corners.map(([x, y]) => [cornerOn(rule.x, x), cornerOn(rule.y, y)] as const);
    return (x, y) => isInside(xOf(x), yOf(y), corners);
}

function placeOn({ log, zero }: LassoRule["x"]): (value: number) => number {
    if (!log) return (value) => value;
    const zeroPlace = zero === null ? Number.NaN : Math.log10(zero);
    return (value) => (value === 0 ? zeroPlace : Math.log10(value));
}

/** An app computes a corner from its place on the screen, and a place past the smallest number gives a 0. No row is past that number. */
function cornerOn({ log }: LassoRule["x"], value: number): number {
    return log ? Math.log10(Math.max(value, Number.MIN_VALUE)) : value;
}

/** Whether a point is inside a closed line: a ray from it crosses the line an odd number of times. A point with a `NaN` is outside. */
function isInside(x: number, y: number, corners: readonly (readonly [number, number])[]): boolean {
    let inside = false;
    let last = corners.at(-1);
    for (const corner of corners) {
        if (last !== undefined) {
            const [x1, y1] = last;
            const [x2, y2] = corner;
            if (y1 > y !== y2 > y && x < (x2 - x1) * ((y - y1) / (y2 - y1)) + x1) inside = !inside;
        }
        last = corner;
    }
    return inside;
}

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

/** The rule of a range and of each side of a box: both ends are in it. A missing number is in no range. */
export function isInRange(value: number, { from, to }: { readonly from: number; readonly to: number }): boolean {
    return value >= from && value <= to;
}

const rowRule = z.strictObject({ kind: z.literal("row"), ...ViewRowSchema.shape });
const rowsRule = z.strictObject(rowList);

/** The rows of one group of a chart. */
export type ViewGroup = NonNullable<z.infer<typeof group>>;

/** What the person selected. A rule names it, thus a selection of any size has one length. */
export const ViewSelectionRuleSchema = z.discriminatedUnion("kind", [
    boxRule,
    lassoRule,
    rangeRule,
    rowRule,
    rowsRule,
    z.strictObject({ kind: z.literal("cell"), ...ViewRowSchema.shape, column: column() }),
    z.strictObject({ kind: z.literal("column"), column: column() }),
    z.strictObject({ kind: z.literal("values"), column: column(), values: z.array(z.string()).min(1).max(MAX_VIEW_NAMES), group }),
]);
export type ViewSelectionRule = z.infer<typeof ViewSelectionRuleSchema>;

/** `count` is null until the app counted the rows of the rule, and `names` holds the first of them. */
const selected = { count: orNull(z.int().min(0)), names: listOf(z.string(), MAX_VIEW_NAMES) };

export const ViewSelectionSchema = z.strictObject({ rule: ViewSelectionRuleSchema, ...selected });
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

const textSize = orNull(z.enum(["small", "medium", "large"]));

/** Each null is the value of the chart itself. */
const look = z
    .strictObject({
        opacity,
        pointSize,
        textSize,
        hideGrid: z.boolean().default(false),
        hideGuides: z.boolean().default(false).describe("The lines of the cut-offs."),
        samples: orNull(z.boolean()).describe("One point for each row over the bars of means or the boxes."),
        hiddenGroups,
    })
    .prefault({});

const form = orNull(z.enum(["chart", "both", "table"])).describe("Null lets the app pick.");

const tableState = z
    .strictObject({
        sort: listOf(z.strictObject({ column: column(), descending: z.boolean().default(false) }), 8).describe("The first key first."),
        hidden: listOf(column(), 1_000).describe("The hidden columns."),
        search: orNull(z.string().min(1)),
    })
    .prefault({});

const pair = z.tuple([z.number(), z.number()]);

const saved = orNull(z.strictObject({ id, name: z.string().min(1) })).describe("The saved region that the shape shows. Null is a shape that nobody saved.");

/** A place on one map of cells, in the values of its axes. */
const cellRegion = z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("box"), x: pair, y: pair, saved }),
    z.strictObject({ kind: z.literal("lasso"), corners: lassoCorners, saved }),
]);

const imageRegion = z.union([z.strictObject({ x: pair, y: pair, saved }), z.strictObject({ corners: lassoCorners, saved })]);

const volumeRegion = z.strictObject({
    corners: z.array(RegionPointSchema).min(MIN_REGION_CORNERS).max(MAX_REGION_CORNERS),
    through: orNull(RegionPointSchema).describe("A point on the last slice of the region. Null is one slice."),
    saved,
});

/** One condition of the shown cells. A filter with no kind is a region. */
const cellFilter = z.discriminatedUnion("kind", [
    z.strictObject({
        kind: z.literal("region").optional().default("region"),
        region: cellRegion,
        map: z.string().min(1).describe("The map of the region, because the filter stays when another map shows."),
        exclude,
    }),
    ...columnFilters,
    rowsFilter,
]);

const GENOME_TRACKS = ["genes", "coverage", "reads", "variants"] as const;

const labelPoints = listOf(ViewRowSchema, MAX_VIEW_NAMES).describe("The points that show their name beside them.");

const CELL_COLUMN =
    "A column names a column of the cells, else the names of the cells, else the gene of that name. The names of the cells have the name of the index in the file, or `cell` when the index has no name.";

export const ViewSchema = z.discriminatedUnion("kind", [
    z.strictObject({
        kind: z.literal("table"),
        source,
        sheet: orNull(z.string().min(1)).describe("The name of the sheet of a workbook. Null is its first sheet."),
        form,
        chart: orNull(ViewChartSchema).describe("Null lets the app pick the chart from the columns."),
        axes: z.strictObject({ x: axis, y: axis }).prefault({}),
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
        columnNames: listOf(z.strictObject({ column: column(), name: z.string().min(1) }), 1_000).describe("The name that a person reads for a column."),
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
        textSize,
    }),
    z.strictObject({ kind: z.literal("run"), runId: id, stepId: orNull(id) }),
    z.strictObject({ kind: z.literal("plan"), planId: id }),
    z.strictObject({ kind: z.literal("report"), threadId: id }),
    z.strictObject({ kind: z.literal("agent"), threadId: id }),
    z.strictObject({
        kind: z.literal("cells"),
        source,
        form,
        map: orNull(z.string().min(1)).describe("The name of the map, for example of a UMAP."),
        color: orNull(
            z.discriminatedUnion("by", [
                z.strictObject({ by: z.literal("column"), column: column() }),
                z.strictObject({
                    by: z.literal("genes"),
                    genes: z.array(z.string().min(1)).min(1).max(3),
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
        labels: z.strictObject({ points: labelPoints }).prefault({}),
        filters: listOf(cellFilter, MAX_VIEW_FILTERS).describe(CELL_COLUMN),
        table: tableState.describe(CELL_COLUMN),
        genes: listOf(z.string().min(1), MAX_TABLE_GENES).describe("The genes that the table shows as columns."),
        selection: orNull(
            z.strictObject({
                rule: z.discriminatedUnion("kind", [...cellRegion.options, rowRule, rowsRule]).describe("A region of the shown map, or rows of the table."),
                ...selected,
            }),
        ),
    }),
    z.strictObject({
        kind: z.literal("image"),
        source,
        image: orNull(z.string().min(1)).describe("The name of the image in the file. Null is its first image."),
        plane: orNull(z.int().min(0)),
        time: orNull(z.int().min(0)),
        channels: orNull(z.array(z.int().min(0)).max(8)).describe("The shown channels."),
        ranges: listOf(z.strictObject({ channel: z.string(), range: pair }), 64),
        // oxlint-disable-next-line eslint-js/no-restricted-syntax -- zod has no schema for a color, and each side that draws takes this one form.
        colors: listOf(z.strictObject({ channel: z.string(), color: z.string().regex(/^#[0-9a-f]{6}$/) }), 64),
        camera: orNull(z.strictObject({ center: pair, zoom: z.number().positive() })).describe(
            "The middle in pixels of the full image, and the pixels of the screen for each pixel of the full image. Null shows the whole image.",
        ),
        region: orNull(imageRegion).describe("The selected rectangle or free shape of the shown image, in pixels of the full image."),
    }),
    z.strictObject({
        kind: z.literal("volume"),
        source,
        plane: z.enum(VOLUME_PLANES).default("axial"),
        place: orNull(z.tuple([z.number(), z.number(), z.number()])).describe("The point of the three planes, in mm."),
        slice: orNull(z.int().min(0)).describe(
            "From 0, as the slider counts: along the shown plane from the right, the back, or the feet of the patient, or in the order of the series for tilted and uneven slices. `place` wins over it. Null of both is the middle.",
        ),
        camera: orNull(z.strictObject({ center: pair, zoom: z.number().positive() })).describe(
            "The middle in mm of the shown plane, and the pixels of the screen for each mm. Null shows the whole slice.",
        ),
        window: orNull(pair),
        region: orNull(volumeRegion).describe("The selected shape on one slice of `plane`: x, y, and z of each corner in mm in RAS."),
    }),
    z.strictObject({
        kind: z.literal("genome"),
        source,
        locus: orNull(z.string().min(1)).describe("For example `chr17:7,661,779-7,687,550`."),
        hiddenTracks: listOf(z.enum(GENOME_TRACKS), GENOME_TRACKS.length),
    }),
    z.strictObject({
        kind: z.literal("structure"),
        source,
        coloring: orNull(z.enum(["secondary", "confidence", "chain"])),
        residues: orNull(z.strictObject({ chain: z.string(), start: z.int(), end: z.int() })),
    }),
]);
export type View = z.infer<typeof ViewSchema>;
/** A `View` as an agent or a link writes it: a member with a default can be absent. */
export type ViewInput = z.input<typeof ViewSchema>;
export type ViewOf<Kind extends View["kind"]> = Extract<View, { kind: Kind }>;

/** A view of a file. */
export type FileView = Extract<View, { source: unknown }>;

/**
 * What a card opens beside the chat. `new` opens a tab, and `open` changes the tab that was open when the person sent
 * the message. Null is only a link. The view holds no selection, because that belongs to the person.
 */
export const LiveViewSchema = z.object({
    version: z.literal(VIEW_VERSION),
    view: ViewSchema.transform((view, ctx): FileView => {
        if ("source" in view) return view;
        ctx.addIssue({ code: "custom", message: "A live view shows a file." });
        return z.NEVER;
    }),
    tab: z.enum(["new", "open"]).nullable(),
});
export type LiveView = z.infer<typeof LiveViewSchema>;
