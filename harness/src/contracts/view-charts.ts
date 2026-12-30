/**
 * The charts of a view: one row for each type, with the columns that it takes, the settings that it draws, and what a
 * person selects on it. The schema of a chart, the refusal of a setting, the drawing, and the text for the agent read this
 * table, thus an app that reads it too offers the same.
 *
 * Browser-safe: imports only `zod` and the modules beside it.
 */

import { z } from "zod";

import { CHART_ORIENTATIONS, CHART_TYPES, type ChartType } from "./chart-types.js";
import { column, GeneNamesSchema, listOf, MAX_FILTER_ITEMS, MAX_VIEW_NAMES, nonEmpty, orNull, ViewRowSchema } from "./row-rules.js";

// ── The columns ─────────────────────────────────────────────────────────────

/**
 * What a role takes. A `number`, a `pValue` from 0 to 1, and a `survival` take a column with numbers, and each other kind
 * takes any column. A `survival` is a probability that never rises over the time of a group (`survivalFault`). A `category` can differ in each row, a `group` has a few values that repeat, a `name` is a text beside a point,
 * and a `place` is a number or a category.
 */
export type ColumnKind = "number" | "pValue" | "survival" | "category" | "group" | "name" | "place";

/**
 * How a person reads a role. The `label` is a professional term that is true for each use of the chart, and not only for
 * its usual example, and the `help` is one sentence for a tooltip. The schema holds neither, because the agent reads its own
 * text there.
 */
export type ColumnRole = {
    readonly kind: ColumnKind;
    readonly label: string;
    readonly help: string;
    /** The chart draws without the column. */
    readonly optional: boolean;
    /** The role takes more than one column. */
    readonly list: boolean;
};

const columnRoles = z.registry<Pick<ColumnRole, "kind" | "label" | "help">>();

const columnOf =
    (kind: ColumnKind) =>
    (label: string, help: string, text?: string): z.ZodString =>
        (text === undefined ? nonEmpty.clone() : column(text)).register(columnRoles, { kind, label, help });

const numbers = columnOf("number");
const COUNT_ROWS = "Omit to count rows. With it, one row per mark.";
const pValues = (help: string, text?: string): z.ZodString => columnOf("pValue")("P value", help, text);
const survivals = columnOf("survival");
const categories = columnOf("category");
const groups = columnOf("group");
const names = columnOf("name");
const places = columnOf("place");

const significance = z.number().positive().max(1);

const chartTree = z.strictObject({
    dataPath: column("The CSV file of the tree: one row for each edge."),
    parent: column("The parent node."),
    child: column("The child node. A leaf is a category of the axis."),
    height: column("The height of the parent."),
});

const testTable = z
    .strictObject({
        dataPath: column("A file of a step of a run, with one row for each test."),
        first: column("The first group: a value of `x`, or a value of `group` when the test has a `category`."),
        second: column(),
        p: column("The p value, adjusted when the run adjusted it."),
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
const parts = {
    x: categories("Category", "One bar for each value.", "The category."),
    y: numbers("Value", "The value of each part, or empty to count rows.", COUNT_ROWS).optional(),
    group: groups("Color", "One segment of the bar for each value."),
};

const track = { dataPath: column(), start: column(), end: column(), label: column() };

// ── The settings ────────────────────────────────────────────────────────────

/** The limits in the numbers that the axis shows, or null for the limits of the data. `log` is for an axis that the chart does not draw as a logarithm itself. A view of an app before the title has none, thus it can be absent. */
const axis = z
    .strictObject({ min: orNull(z.number()), max: orNull(z.number()), log: z.boolean().default(false), title: nonEmpty.nullable().optional() })
    .refine(({ min, max }) => min === null || max === null || min < max, { message: "`min` is less than `max`.", path: ["min"] })
    .prefault({});

export const opacity = orNull(z.number().min(0).max(1));
/** The radius of a point in CSS pixels. */
export const pointSize = orNull(z.number().positive().max(20));
/** The groups that the legend hides. Null names the rows with no group, because a group can have an empty name. */
export const hiddenGroups = listOf(z.string().nullable(), MAX_FILTER_ITEMS);

/** Each null is the value of the chart itself. */
const look = z.strictObject({
    opacity,
    pointSize,
    textSize: orNull(z.enum(["small", "medium", "large"])),
    hideGrid: z.boolean().default(false),
    hideGuides: z.boolean().default(false).describe("The lines of the cut-offs."),
    samples: orNull(z.boolean()).describe("One point for each row over the bars of means or the boxes."),
    hiddenGroups,
});

export const pair = z.tuple([z.number(), z.number()]);
const lowToHigh = pair.refine(([low, high]) => low < high, { message: "The low end is less than the high end." });

/** The zoomed part of a chart of points. It is apart from the limits of `axes`, which a person typed and which stay when the zoom ends. */
export const chartCamera = orNull(z.strictObject({ x: lowToHigh, y: lowToHigh })).describe(
    "The shown part, in the unit of the limits. Null is the whole chart.",
);

export const labelPoints = listOf(ViewRowSchema, MAX_VIEW_NAMES).describe("The points with a shown name.");

const labels = z.strictObject({
    top: orNull(z.int().min(0).max(MAX_VIEW_NAMES)).describe("The count of the names that the chart picks. Null is the count of the chart."),
    points: labelPoints,
});

const axes = z.strictObject({ x: axis, y: axis });

/** Each setting by its place in the view. */
export const CHART_SETTINGS = [
    "axes.x.min",
    "axes.x.max",
    "axes.x.log",
    "axes.x.title",
    "axes.y.min",
    "axes.y.max",
    "axes.y.log",
    "axes.y.title",
    "camera",
    "look.opacity",
    "look.pointSize",
    "look.textSize",
    "look.hideGrid",
    "look.hideGuides",
    "look.samples",
    "look.hiddenGroups",
    "labels.points",
    "labels.top",
] as const;
export type ChartSetting = (typeof CHART_SETTINGS)[number];

const limits = { x: ["axes.x.min", "axes.x.max"], y: ["axes.y.min", "axes.y.max"] } as const;
const points = ["look.opacity", "look.pointSize"] as const;
const titles = ["axes.x.title", "axes.y.title"] as const;

// ── The table ───────────────────────────────────────────────────────────────

/**
 * What a coordinate of the drawn chart is: the value of the column on a straight axis (`linear`) or on a log axis (`log`),
 * or `-log10` of the value (`neg_log10`).
 */
export type AxisScale = "linear" | "log" | "neg_log10";

/**
 * What a person selects. A press on one mark selects its `row`, or each row with its value in one role (`values`) or with a
 * number in its bin (`range`), in the `group` of a second role. A drag selects a box or a lasso on the `plane` of the two
 * axes, or a range of `x`.
 *
 * When the facts give a count, use `countMarkRuleOf` for presses. Pass the Position column kind to `countArea` for a counted stem.
 */
export type ChartSelection = {
    readonly press: "row" | ({ readonly group?: string } & ({ readonly values: string } | { readonly range: string }));
    readonly area?: "plane" | "x";
};

type ChartRow = {
    readonly chart: z.ZodType;
    readonly settings: readonly ChartSetting[];
    readonly selection: ChartSelection;
    readonly countArea?: (kind: "number" | "text") => "x" | undefined;
    /** The scale that the type itself sets for an axis, where it is not `linear`. */
    readonly scales?: { readonly x?: AxisScale; readonly y?: AxisScale };
};

/** Each type of a chart with the columns that it reads. An order of the categories is the order of the rows. */
export const VIEW_CHARTS = {
    heatmap: {
        chart: z.strictObject({
            type: z.literal("heatmap"),
            x: categories("Columns", "One column of the matrix for each value.", "For example the sample."),
            y: categories("Rows", "One row of the matrix for each value.", "For example the gene."),
            value: numbers("Value", "The value that sets cell color, or empty to count rows.", COUNT_ROWS).optional(),
            tracks: z
                .array(categories("Annotation", "A strip of colors along the columns."))
                .min(1)
                .max(4)
                .optional()
                .describe("Strips over the matrix, for example the condition of a sample."),
            trees: z
                .strictObject({ x: chartTree.optional(), y: chartTree.optional() })
                .refine(({ x, y }) => x !== undefined || y !== undefined, { message: "Give the tree of `x`, of `y`, or both." })
                .optional()
                .describe("The dendrogram of an axis, which orders it."),
        }),
        settings: [...titles, "look.textSize"],
        selection: { press: { values: "x", group: "y" } },
    },
    upset: {
        chart: z.strictObject({
            type: z.literal("upset").describe("One row for each member of each set. The figure counts the intersections."),
            x: categories("Element", "A member of one set or of more.", "The member, for example the gene."),
            group: groups("Set", "One row of the matrix for each value.", "The set, at most 12."),
        }),
        settings: ["look.textSize"],
        selection: { press: { values: "x" } },
    },
    km: {
        chart: z
            .strictObject({
                type: z
                    .literal("km")
                    .describe(
                        "Calculate from one row per subject with `event`, or draw a finished curve in `y`. Use time and event from one endpoint. Set `axes.y.title` when the endpoint is known.",
                    ),
                x: numbers("Time", "The time since the start of the follow-up."),
                y: survivals("Event-free probability", "Also called survival probability, S(t).", "The event-free probability, from 0 to 1.").optional(),
                event: groups("Event", "Whether the event occurred or the follow-up ended first.").optional(),
                eventIs: z
                    .array(nonEmpty)
                    .min(1)
                    .max(MAX_FILTER_ITEMS)
                    .optional()
                    .describe(
                        "Read the values of `event` first. These mean that it occurred, for example `1:DECEASED`, or 0 of a `CNSR`. The others are censored.",
                    ),
                subject: categories(
                    "Subject",
                    "The identifier of the subject, which occurs one time.",
                    "The patient. Name it when the table has one, because repeated rows give a wrong curve.",
                ).optional(),
                group: groups("Group", "One curve for each value.").optional(),
                low: numbers("Lower limit", "The lower end of the interval around the curve.").optional(),
                high: numbers("Upper limit", "The upper end of the interval around the curve.").optional(),
                censor: numbers("Censored", "The number censored at this time.", "The censored count.").optional(),
                risk: numbers("Number at risk", "The number still followed at this time.").optional(),
            })
            .refine(bothLimits, LONE_LIMIT)
            .refine(({ y, event }) => (y === undefined) !== (event === undefined), {
                message: "Give `event` for one row for each subject, or `y` for a finished curve, and not both.",
                path: ["event"],
            })
            .refine(({ event, eventIs }) => (event === undefined) === (eventIs === undefined), {
                message: "Give `event` and `eventIs` together.",
                path: ["eventIs"],
            })
            .refine(({ event, subject }) => event !== undefined || subject === undefined, {
                message: "`subject` is only for `event`, because a finished curve has no row for each subject.",
                path: ["subject"],
            })
            .refine(({ event, low, high, censor, risk }) => event === undefined || [low, high, censor, risk].every((one) => one === undefined), {
                message: "`low`, `high`, `censor`, and `risk` are only for `y`, because the chart calculates them from `event`.",
                path: ["event"],
            }),
        settings: [...titles, "look.textSize"],
        selection: { press: { values: "group" } },
    },
    violin: {
        chart: z.strictObject({
            type: z.literal("violin").describe("One row for each observation."),
            x: categories("Category", "One violin for each value.", "The category."),
            y: numbers("Value", "The variable whose density the violin shows.", "The value."),
            group: groups("Color", "One violin for each value, side by side in each category.", "A split of each category.").optional(),
        }),
        settings: [...titles, ...limits.y, "look.pointSize", "look.samples", "look.hiddenGroups", "look.hideGrid", "look.textSize"],
        selection: { press: { values: "x", group: "group" } },
    },
    forest: {
        chart: z.strictObject({
            type: z.literal("forest").describe("One row for each term."),
            y: categories("Category", "One row for each value.", "The term."),
            x: numbers("Estimate", "The point estimate, for example a hazard ratio or a mean difference.", "The estimate."),
            low: numbers("Lower limit", "The lower end of the interval around the estimate."),
            high: numbers("Upper limit", "The upper end of the interval around the estimate."),
            p: pValues("Raw or adjusted, as a text beside the estimate.").optional(),
            size: numbers("Weight", "The area of the square.", "The weight.").optional(),
        }),
        settings: [...titles, "look.textSize"],
        selection: { press: "row" },
    },
    dotplot: {
        chart: z.strictObject({
            type: z.literal("dotplot").describe("One row for each dot."),
            y: categories("Category", "One row for each value.", "The category, for example the pathway."),
            x: places("X", "The horizontal axis, numeric or categorical.", "A category or a number, for example the gene ratio."),
            size: numbers("Size", "The area of the dot.").optional(),
            color: numbers("Color", "A continuous color scale.", "A number.").optional(),
            label: names("Label", "The text of the dot on hover.").optional(),
        }),
        settings: [...titles, ...limits.x, "axes.x.log", ...points, "look.hideGrid", "look.textSize"],
        selection: { press: "row" },
    },
    volcano: {
        chart: z
            .strictObject({
                type: z.literal("volcano").describe("One row for each gene."),
                x: numbers("Effect size", "The signed effect, for example a log2 fold change or a beta.", "The effect, for example the log2 fold change."),
                y: pValues("Raw or adjusted, and the axis shows its -log10.", "The p value itself. The figure takes its -log10."),
                label: names("Label", "The text beside a point.", "The name of the gene. The eight most significant ones show.").optional(),
                group: groups(
                    "Color",
                    "One color for each value, in place of the direction of the effect.",
                    "The color of a category, in place of the colors of the change.",
                ).optional(),
                color: numbers("Color scale", "A continuous color scale, in place of the color of a category.", "A number, in place of `group`.").optional(),
                thresholds: z
                    .strictObject({ significance, effect: z.number().min(0) })
                    .optional()
                    .describe("The cuts of the lines, the names, and the colors of the change. The default is 0.05 and 1."),
            })
            .refine(oneColor, TWO_COLORS),
        settings: [
            ...titles,
            ...limits.x,
            "axes.x.log",
            ...limits.y,
            "camera",
            ...points,
            "look.hiddenGroups",
            "look.hideGuides",
            "look.hideGrid",
            "labels.points",
            "labels.top",
            "look.textSize",
        ],
        scales: { y: "neg_log10" },
        selection: { press: "row", area: "plane" },
    },
    ma: {
        chart: z.strictObject({
            type: z.literal("ma").describe("One row for each gene."),
            x: numbers("Mean signal", "The mean over all samples, not log-transformed.", "The mean, not its logarithm."),
            y: numbers("Effect size", "The signed effect, for example a log2 fold change.", "The effect."),
            p: pValues("Raw or adjusted, and the cut-off sets the color.", "The p value, which gives the colors.").optional(),
            label: names("Label", "The text of the point on hover.", "On hover.").optional(),
            thresholds: z.strictObject({ significance }).optional().describe("The cut of the colors. The default is 0.1."),
        }),
        settings: [
            ...titles,
            ...limits.x,
            ...limits.y,
            "axes.y.log",
            "camera",
            ...points,
            "look.hiddenGroups",
            "look.hideGuides",
            "look.hideGrid",
            "labels.points",
            "look.textSize",
        ],
        scales: { x: "log" },
        selection: { press: "row", area: "plane" },
    },
    manhattan: {
        chart: z.strictObject({
            type: z.literal("manhattan").describe("One row for each variant. For a larger table, keep each p under 0.01 and a random sample of the others."),
            x: numbers("Position", "The cumulative position along the genome.", "The position along the genome, cumulative over the chromosomes."),
            y: pValues("Raw or adjusted, and the axis shows its -log10.", "The p value itself."),
            group: groups("Chromosome", "The chromosomes alternate in two colors.", "The chromosome."),
            label: names("Label", "The text at the lead of each peak.", "The name of the variant. The lead of each peak shows.").optional(),
        }),
        settings: [
            ...titles,
            ...limits.x,
            ...limits.y,
            ...points,
            "look.hiddenGroups",
            "look.hideGuides",
            "look.hideGrid",
            "labels.points",
            "labels.top",
            "look.textSize",
        ],
        scales: { y: "neg_log10" },
        selection: { press: "row", area: "plane" },
    },
    qq: {
        chart: z
            .strictObject({
                type: z
                    .literal("qq")
                    .describe(
                        "Give `p` for raw p values. For large tables, compute quantiles over all rows under study, then thin the finished `x` and `y` coordinates. Keep all p values when you compute ranks.",
                    ),
                p: pValues("Unadjusted p values, with plotted values strictly between 0 and 1.", "Use the unadjusted p values.").optional(),
                x: numbers("Expected -log10(P)", "The quantile under the null hypothesis.", "The expected -log10(p).").optional(),
                y: numbers("Observed -log10(P)", "The quantile of the test at the same rank.", "The observed -log10(p).").optional(),
                low: numbers("Lower limit", "The lower end of the band under the null hypothesis.", "The lower limit of the band, with `high`.").optional(),
                high: numbers("Upper limit", "The upper end of the band under the null hypothesis.").optional(),
            })
            .refine(bothLimits, LONE_LIMIT)
            .refine(
                ({ p, x, y, low, high }) => (p === undefined ? x !== undefined && y !== undefined : [x, y, low, high].every((field) => field === undefined)),
                {
                    message: "Give `p` for raw p values or `x` and `y` for finished coordinates. The band goes with finished coordinates.",
                    path: ["p"],
                },
            ),
        settings: [...titles, ...limits.x, ...limits.y, ...points, "look.hideGuides", "look.hideGrid", "look.textSize"],
        // A region needs source columns for both axes. With raw p values, only point selection has source rows.
        selection: { press: "row", area: "plane" },
    },
    pca: {
        chart: z.strictObject({
            type: z.literal("pca").describe("One row for each sample."),
            x: numbers(
                "X component",
                "The scores of the component on the horizontal axis.",
                "The first component. Give its share of the variance in its title.",
            ),
            y: numbers("Y component", "The scores of the component on the vertical axis.", "The second component."),
            group: groups("Color", "One color for each value.", "The color.").optional(),
            shape: groups("Shape", "One symbol for each value.", "The symbol, for example the batch.").optional(),
            label: names(
                "Label",
                "The text beside the point, for 20 points at most.",
                "The name of the sample. At most 20 samples show it beside the point, and more show it on hover.",
            ).optional(),
        }),
        settings: [...titles, ...limits.x, ...limits.y, ...points, "look.hiddenGroups", "look.hideGrid", "labels.points", "look.textSize"],
        selection: { press: "row", area: "plane" },
    },
    roc: {
        chart: z
            .strictObject({
                type: z.literal("roc").describe("Give `score`, `class`, and `positive` for raw rows, or `x` and `y` for a finished curve."),
                score: numbers("Score", "A higher score indicates the positive class.").optional(),
                class: groups("Class", "The observed class of each row.").optional(),
                positive: nonEmpty.optional().describe("The positive class value. For a numeric column, the text gives the number, for example `1.0` for 1."),
                x: numbers("False positive rate", "1 minus the specificity.", "The false positive rate.").optional(),
                y: numbers("True positive rate", "The sensitivity.", "The true positive rate.").optional(),
                group: groups("Group", "One finished curve for each value.", "The curve. Put the AUC into its name.").optional(),
            })
            .refine(
                ({ score, class: observed, positive, x, y, group }) =>
                    score === undefined && observed === undefined && positive === undefined
                        ? x !== undefined && y !== undefined
                        : score !== undefined && observed !== undefined && positive !== undefined && x === undefined && y === undefined && group === undefined,
                { message: "Give `score`, `class`, and the positive class value in `positive`, or give `x` and `y` for a finished curve.", path: ["positive"] },
            )
            .refine(({ score, class: observed }) => score === undefined || score !== observed, {
                message: "Give different columns for `score` and `class`.",
                path: ["class"],
            }),
        settings: [...titles, "look.textSize"],
        selection: { press: { values: "group" } },
    },
    gsea: {
        chart: z.strictObject({
            type: z.literal("gsea").describe("One row for each rank of each gene set."),
            x: numbers("Rank", "The position in the ranked list.", "The rank."),
            y: numbers("Running score", "The running enrichment score at this rank.", "The running score."),
            hit: numbers("Hit", "1 for a member of the set, else 0.", "1 where the gene is in the set, else 0."),
            metric: numbers("Ranking metric", "The statistic that orders the list.", "The ranked metric, equal for each set."),
            group: groups("Set", "One curve for each value.", "The gene set, at most 8.").optional(),
        }),
        settings: [...titles, "look.textSize"],
        selection: { press: { values: "group" } },
    },
    sankey: {
        chart: z.strictObject({
            type: z
                .literal("sankey")
                .describe("One row for each flow, for example of patients between two visits. A name is one node, thus put the stage into it."),
            x: categories("Source", "The node where the flow starts.", "The source."),
            y: categories("Target", "The node where the flow ends.", "The target."),
            value: numbers("Value", "The width of the flow."),
            group: groups("Color", "One color for each value.", "The color of the flow.").optional(),
        }),
        settings: ["look.textSize"],
        selection: { press: { values: "x", group: "y" } },
    },
    scatter: {
        chart: z
            .strictObject({
                type: z.literal("scatter").describe("One row for each point."),
                x: places("X", "The horizontal axis, numeric or categorical."),
                y: places("Y", "The vertical axis, numeric or categorical."),
                group: groups("Color", "One color for each value.", "The color of a category.").optional(),
                color: numbers("Color scale", "A continuous color scale, in place of the color of a category.", "A number, in place of `group`.").optional(),
                size: numbers("Size", "The area of the point.", "A number.").optional(),
                label: names("Label", "The text beside a point.").optional(),
            })
            .refine(oneColor, TWO_COLORS),
        settings: [
            ...titles,
            ...limits.x,
            "axes.x.log",
            ...limits.y,
            "axes.y.log",
            "camera",
            ...points,
            "look.hiddenGroups",
            "look.hideGrid",
            "labels.points",
            "look.textSize",
        ],
        selection: { press: "row", area: "plane" },
    },
    embedding: {
        chart: z
            .strictObject({
                type: z.literal("embedding").describe("One row for each cell, for example of a UMAP."),
                x: numbers("X dimension", "The coordinate on the horizontal axis."),
                y: numbers("Y dimension", "The coordinate on the vertical axis."),
                group: groups("Color", "One color for each value.", "The cluster or the cell type.").optional(),
                color: numbers("Color scale", "A continuous color scale, in place of the color of a category.", "A number, in place of `group`.").optional(),
            })
            .refine(oneColor, TWO_COLORS),
        settings: [...titles, ...limits.x, ...limits.y, "camera", ...points, "look.hiddenGroups", "labels.points", "look.textSize"],
        selection: { press: "row", area: "plane" },
    },
    bar: {
        chart: z
            .strictObject({
                type: z.literal("bar"),
                x: categories("Category", "One bar for each value.", "The category."),
                y: numbers(
                    "Value",
                    "The value to summarize, or empty to count rows.",
                    "Omit to count rows. Repeated values give their mean and standard deviation.",
                ).optional(),
                group: groups("Color", "One bar for each value, side by side in each category.", "A split of each category.").optional(),
                low: numbers("Lower limit", "The lower end of the error bar.", "The lower end of the error bar, with `high`.").optional(),
                high: numbers("Upper limit", "The upper end of the error bar.").optional(),
                tests: testTable,
                orientation: z
                    .enum(CHART_ORIENTATIONS)
                    .optional()
                    .describe("`horizontal` fits long categories. Use `x` for Category. If supplied, `y` takes one value per bar."),
            })
            .refine(bothLimits, LONE_LIMIT)
            .refine(categoryHasGroup, LONE_CATEGORY)
            .refine(({ y, low, tests }) => y !== undefined || (low === undefined && tests === undefined), {
                message: "`low`, `high`, and `tests` need a Value column.",
                path: ["y"],
            })
            .refine(({ orientation, tests }) => orientation !== "horizontal" || tests === undefined, {
                message: "`tests` draw over vertical bars only.",
                path: ["orientation"],
            }),
        settings: [...titles, ...limits.y, ...points, "look.samples", "look.hiddenGroups", "look.hideGrid", "look.textSize"],
        selection: { press: { values: "x", group: "group" } },
    },
    line: {
        chart: z.strictObject({
            type: z.literal("line").describe('One row for each point of each line, or repeated measurements with `aggregate: "mean"`.'),
            x: places("X", "The horizontal axis, numeric or categorical."),
            y: places("Y", "The vertical axis, numeric or categorical."),
            group: groups("Group", "One line for each value.", "The line.").optional(),
            aggregate: z.literal("mean").optional().describe("Draw the mean of the numeric y values at each x in each group."),
        }),
        settings: [...titles, ...limits.x, "axes.x.log", ...limits.y, "axes.y.log", "look.opacity", "look.hiddenGroups", "look.hideGrid", "look.textSize"],
        selection: { press: { values: "group" } },
    },
    histogram: {
        chart: z.strictObject({
            type: z.literal("histogram").describe("One row for each observation. The chart counts them in bins."),
            x: numbers("Value", "The variable whose distribution the bins count.", "The value."),
            group: groups("Color", "One color in each bin for each value.", "The color of a category.").optional(),
            arrangement: z
                .enum(["stacked", "overlaid"])
                .optional()
                .describe("The groups in a bin. Use `overlaid` to compare the shapes, and `stacked`, the default, to show the total."),
        }),
        settings: [...titles, ...limits.x, ...limits.y, "look.opacity", "look.hiddenGroups", "look.hideGrid", "look.textSize"],
        selection: { press: { range: "x", group: "group" } },
    },
    box: {
        chart: z
            .strictObject({
                type: z.literal("box").describe("One row for each observation."),
                x: categories("Category", "One box for each value.", "The category."),
                y: numbers("Value", "The variable whose quartiles the box shows.", "The value."),
                group: groups("Color", "One box for each value, side by side in each category.", "A split of each category.").optional(),
                tests: testTable,
            })
            .refine(categoryHasGroup, LONE_CATEGORY),
        settings: [...titles, ...limits.y, "axes.y.log", ...points, "look.samples", "look.hiddenGroups", "look.hideGrid", "look.textSize"],
        selection: { press: { values: "x", group: "group" } },
    },
    pie: {
        chart: z.strictObject({
            type: z.literal("pie"),
            group: categories("Category", "One slice for each value."),
            value: numbers("Value", "The size of the slice, or empty to count rows.", COUNT_ROWS).optional(),
            donut: z.boolean().optional(),
        }),
        settings: ["look.textSize"],
        selection: { press: "row" },
    },
    radar: {
        chart: z.strictObject({
            type: z.literal("radar").describe("One row for each corner of each polygon."),
            x: categories("Axis", "One axis for each value.", "The axis, for example the gene."),
            y: numbers("Value", "The distance from the center, on one scale for all axes.", "The value, on one scale for all axes."),
            group: groups("Group", "One polygon for each value.", "The polygon."),
        }),
        settings: ["look.textSize"],
        selection: { press: { values: "group" } },
    },
    "stacked-bar": {
        chart: z.strictObject({
            type: z.literal("stacked-bar"),
            ...parts,
        }),
        settings: [...titles, ...limits.y, "look.opacity", "look.hiddenGroups", "look.hideGrid", "look.textSize"],
        selection: { press: "row" },
    },
    "normalized-bar": {
        chart: z.strictObject({
            type: z.literal("normalized-bar").describe("The same as `stacked-bar`, with the share of each part."),
            ...parts,
        }),
        settings: [...titles, ...limits.y, "look.opacity", "look.hiddenGroups", "look.hideGrid", "look.textSize"],
        selection: { press: "row" },
    },
    oncoprint: {
        chart: z.strictObject({
            type: z.literal("oncoprint").describe("One row for each alteration. A row with an empty `value` is a sample with none."),
            x: categories("Columns", "One column of the matrix for each value.", "The sample."),
            y: categories("Rows", "One row of the matrix for each value.", "The gene."),
            value: groups("Alteration", "The class of the alteration, which sets the glyph.", "The class, for example `Missense_Mutation`."),
            tracks: z
                .array(categories("Annotation", "A strip of colors along the columns."))
                .min(1)
                .max(4)
                .optional()
                .describe("Strips over the matrix, for example the subtype of a sample."),
            genes: GeneNamesSchema.optional().describe("Use no filter on `y` with it. Default: the 30 most altered."),
        }),
        settings: [...titles, "look.textSize"],
        selection: { press: { values: "x", group: "y" } },
    },
    lollipop: {
        chart: z.strictObject({
            type: z.literal("lollipop").describe("Mutations of one protein."),
            x: numbers("Position", "The residue number along the protein.", "The position of the amino acid."),
            y: numbers("Value", "The height of the stem, or empty to count rows.", COUNT_ROWS).optional(),
            group: groups("Color", "One color for each value.", "The class of the mutation.").optional(),
            label: names("Label", "The text over the three highest stems.", "The change of the protein.").optional(),
            track: z
                .strictObject({ ...track, length: column("The length of the protein.").optional() })
                .optional()
                .describe("The table of the protein domains."),
        }),
        settings: [...titles, ...limits.x, ...limits.y, ...points, "look.hiddenGroups", "look.hideGrid", "labels.points", "look.textSize"],
        selection: { press: "row", area: "plane" },
        countArea: (kind: "number" | "text"): "x" | undefined => (kind === "number" ? "x" : undefined),
    },
    locuszoom: {
        chart: z.strictObject({
            type: z.literal("locuszoom").describe("One row for each variant of one region."),
            x: numbers("Position", "The position on the chromosome in base pairs.", "The position in base pairs."),
            y: pValues("Raw or adjusted, and the axis shows its -log10.", "The p value itself."),
            color: numbers("LD (r²)", "The r² with the lead variant, from 0 to 1.", "The r² with the lead variant."),
            label: names("Label", "The text beside a point.").optional(),
            metric: numbers("Recombination rate", "The line on the second axis, in cM per Mb.", "The recombination rate.").optional(),
            group: groups("Chromosome", "One value for the whole region.", "The chromosome, one for all rows.").optional(),
            track: z.strictObject(track).optional().describe("The table of the genes."),
        }),
        settings: [...titles, ...limits.x, ...limits.y, ...points, "look.hideGuides", "look.hideGrid", "labels.points", "look.textSize"],
        scales: { y: "neg_log10" },
        selection: { press: "row", area: "plane" },
    },
    network: {
        chart: z
            .strictObject({
                type: z
                    .literal("network")
                    .describe(
                        "One row for each edge, for example of terms that share genes. A row with an empty `y` gives `size` and the color of the node `x`.",
                    ),
                x: categories("Node", "The first end of the edge."),
                y: categories("Neighbor", "The second end of the edge.", "The other node."),
                value: numbers("Edge weight", "The width of the edge.", "The weight.").optional(),
                size: numbers("Node size", "The area of the node.").optional(),
                group: groups("Color", "One color for each value.").optional(),
                color: numbers("Color scale", "A continuous color scale, in place of the color of a category.", "A number, in place of `group`.").optional(),
            })
            .refine(oneColor, TWO_COLORS),
        settings: ["look.textSize"],
        selection: { press: { values: "x", group: "y" } },
    },
    chord: {
        chart: z.strictObject({
            type: z.literal("chord").describe("Flows inside one set, for example signals between cell types. The rows of one pair add up."),
            x: categories("Source", "The sector where the flow starts.", "The source."),
            y: categories("Target", "The sector where the flow ends.", "The target."),
            value: numbers("Value", "The width of the flow, and with no column the rows count.", "Without it, a flow counts its rows.").optional(),
        }),
        settings: ["look.textSize"],
        selection: { press: { values: "x", group: "y" } },
    },
    waterfall: {
        chart: z.strictObject({
            type: z.literal("waterfall").describe("The best response in a trial, one sorted bar for each patient."),
            x: categories("Category", "One bar for each value."),
            y: numbers("Value", "The signed height of the bar.", "The change in percent."),
            group: groups("Color", "One color for each value.").optional(),
        }),
        settings: [...titles, ...limits.y, "look.opacity", "look.hiddenGroups", "look.hideGuides", "look.hideGrid", "look.textSize"],
        selection: { press: "row" },
    },
    swimmer: {
        chart: z.strictObject({
            type: z.literal("swimmer").describe("One row for each period or event of a patient. An empty `high` is an event at `low`."),
            y: categories("Lane", "One lane for each value.", "The patient."),
            low: numbers("Start", "The start of the period, or the time of the event.", "The start."),
            high: numbers("End", "The end of the period, and an empty cell marks an event.", "The end."),
            group: groups("Color", "One color for each kind of period or event.", "The kind of the period or event.").optional(),
            censor: numbers("Ongoing", "1 for a period that continues past its end, else 0.", "1 where the patient goes on after the end, else 0.").optional(),
        }),
        settings: [...titles, ...limits.x, "look.hiddenGroups", "look.hideGrid", "look.textSize"],
        selection: { press: "row" },
    },
    beeswarm: {
        chart: z
            .strictObject({
                type: z.literal("beeswarm").describe("One row for each point, for example each SHAP value."),
                x: numbers("Value", "The number on the horizontal axis.", "The value."),
                y: categories("Category", "One row for each value.", "The category, for example the feature."),
                group: groups("Color", "One color for each value.").optional(),
                color: numbers(
                    "Color scale",
                    "A continuous color scale, in place of the color of a category.",
                    "A number, in place of `group`. For SHAP, the feature value from 0 to 1.",
                ).optional(),
                label: names("Label", "The text of the point on hover.", "On hover.").optional(),
            })
            .refine(oneColor, TWO_COLORS),
        settings: [...titles, ...limits.x, "axes.x.log", ...points, "look.hiddenGroups", "look.hideGuides", "look.hideGrid", "look.textSize"],
        selection: { press: "row", area: "x" },
    },
} satisfies Record<ChartType, ChartRow>;

const { heatmap, ...others } = VIEW_CHARTS;
export const ViewChartSchema = z.discriminatedUnion("type", [heatmap.chart, ...Object.values(others).map(({ chart }) => chart)]);
export type ViewChart = z.infer<typeof ViewChartSchema>;
export type ViewChartType = ViewChart["type"];

const rowOf = (type: ChartType): ChartRow => VIEW_CHARTS[type];

/** The files that a chart reads beside its table. */
export function pathsOfChart(chart: ViewChart | null): string[] {
    const { trees, tests, track } = { trees: undefined, tests: undefined, track: undefined, ...chart };
    return [trees?.x, trees?.y, tests, track].flatMap((file) => (file === undefined ? [] : [file.dataPath]));
}

/** The roles of the columns of a type, by their members of the chart, in the order of the schema. */
export function rolesOf(type: ChartType): ReadonlyMap<string, ColumnRole> {
    const roles = new Map<string, ColumnRole>();
    for (const [name, member] of Object.entries(VIEW_CHARTS[type].chart.shape)) {
        const optional = member instanceof z.ZodOptional;
        const required: unknown = optional ? member.unwrap() : member;
        const list = required instanceof z.ZodArray;
        const one: unknown = list ? required.element : required;
        const role = one instanceof z.ZodType ? columnRoles.get(one) : undefined;
        if (role !== undefined) roles.set(name, { ...role, optional, list });
    }
    return roles;
}

/** A computed curve can rise by an error of the numbers. */
const RISE_TOLERANCE = 1e-9;

type SurvivalPoint = { readonly group: string; readonly time: number; readonly share: number };

/**
 * The first place where the rows are no survival curve: a share outside of 0 to 1, or a share over an earlier one of its
 * group. A column of events has such a place, but for one whose events all come first.
 */
export function survivalFault(
    points: readonly SurvivalPoint[],
): { readonly group: string; readonly time: number; readonly from: number; readonly to: number } | undefined {
    // `before` is the lowest share of the earlier times, because two rows of one time have no order.
    const groups = new Map<string, { time: number; lowest: number; before: number }>();
    for (const { group, time, share } of [...points].sort((a, b) => a.time - b.time)) {
        const seen = groups.get(group) ?? { time, lowest: 1, before: 1 };
        const before = time > seen.time ? seen.lowest : seen.before;
        if (share < 0 || share > 1 || share > before + RISE_TOLERANCE) return { group, time, from: before, to: share };
        groups.set(group, { time, before, lowest: Math.min(seen.lowest, share) });
    }
    return undefined;
}

/** The scale that the type of the chart sets for an axis. */
export const chartScale = (type: ChartType, axis: "x" | "y"): AxisScale => rowOf(type).scales?.[axis] ?? "linear";

/** The types whose chart draws the setting. */
export const typesWith = (setting: ChartSetting): ChartType[] => CHART_TYPES.filter((type) => rowOf(type).settings.includes(setting));

// ── The settings of a view ──────────────────────────────────────────────────

const MembersSchema = z.looseObject({});

const settingAt = (members: unknown, place: ChartSetting): unknown =>
    place.split(".").reduce<unknown>((value, name) => MembersSchema.safeParse(value).data?.[name], members);

/** The settings of the chart of a view. */
export const ChartSettingsSchema = z.object({ axes: axes.prefault({}), camera: chartCamera, labels: labels.prefault({}), look: look.prefault({}) });

const PLAIN = ChartSettingsSchema.parse({});

/** The value of a setting in a view that sets nothing. */
export const plainSetting = (place: ChartSetting): unknown => settingAt(PLAIN, place);

/** Whether `members` of a view set the setting. A default sets nothing, because a model can write each member. */
export function isSet(members: object, place: ChartSetting): boolean {
    const value = settingAt(members, place);
    return value !== undefined && value !== null && JSON.stringify(value) !== JSON.stringify(plainSetting(place));
}

/** A value that asks for no point and for no name, thus a chart with none draws it. */
const ASKS_NOTHING: Partial<Record<ChartSetting, unknown>> = { "look.samples": false, "labels.top": 0 };

/** The settings that `members` of a view set, and the chart does not draw. */
export const undrawnSettings = (type: ChartType, members: object): ChartSetting[] =>
    CHART_SETTINGS.filter((place) => !rowOf(type).settings.includes(place) && isSet(members, place) && settingAt(members, place) !== ASKS_NOTHING[place]);

/**
 * The types that draw at most one setting of a group, as the agent reads them. Each request carries this text, thus it
 * holds only the types that refuse the most. A refusal gives the settings of any other type.
 */
function fewDrawn(group: "axes" | "look"): string {
    const typesOf = new Map<string, ChartType[]>();
    for (const type of CHART_TYPES) {
        const drawn = new Set(rowOf(type).settings.flatMap((place) => (place.startsWith(`${group}.`) ? [place.slice(place.lastIndexOf(".") + 1)] : [])));
        if (drawn.size > 1) continue;
        const [only = ""] = drawn;
        typesOf.set(only, [...(typesOf.get(only) ?? []), type]);
    }
    return [...typesOf].map(([only, types]) => `${only === "" ? "None" : `Only \`${only}\``} for ${types.join(", ")}.`).join(" ");
}

const TITLE_RULE =
    "Set `title` only when a name in the data or the person tells the real quantity or endpoint. Keep one that is there, unless the person asks.";

/** The members of the view of a table that set its chart. */
export const chartSettings = {
    axes: axes.prefault({}).describe(`${fewDrawn("axes")} ${TITLE_RULE}`),
    camera: chartCamera,
    labels: labels.prefault({}).describe(`Only for ${typesWith("labels.points").join(", ")}, and \`top\` only for ${typesWith("labels.top").join(", ")}.`),
    look: look.prefault({}).describe(fewDrawn("look")),
};
