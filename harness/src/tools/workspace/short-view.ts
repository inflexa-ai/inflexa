/**
 * The short form of a view in `show_file`: the kind and the top controls. The schema of each view is ten times longer, and
 * each request of the chat holds it. The other members of a view stay as they are.
 */

import { err, ok, type Result } from "neverthrow";
import { z } from "zod";

import {
    MAX_FILTER_ITEMS,
    MAX_VIEW_FILTERS,
    MAX_VIEW_NAMES,
    ViewRowSchema,
    ViewSchema,
    type FileView,
    type ViewChartType,
    type ViewFilter,
    type ViewOf,
} from "../../contracts/view.js";

const name = z.string().min(1);

const axisInput = z.strictObject({
    min: z.number().nullable().optional().describe("Null is the limit of the data."),
    max: z.number().nullable().optional(),
    log: z.boolean().optional(),
});

const filterInput = z.strictObject({
    column: name,
    values: z.array(z.string()).min(1).max(MAX_FILTER_ITEMS).optional(),
    from: z.number().optional(),
    to: z.number().optional(),
    exclude: z.boolean().optional().describe("Removes the rows that match, for a set of values or a range with both ends."),
});

export const shortViewInput = z.strictObject({
    kind: z
        .enum(["table", "file", "cells", "image", "volume", "genome", "structure"])
        .describe("`cells` is a map of cells, and `file` is a document, a notebook, or code."),
    form: z.enum(["chart", "both", "table"]).optional().describe("Table and cells."),
    sheet: name.optional().describe("The sheet of a workbook. In the open tab, only to show another sheet: it starts with no control of the open one."),
    color: z
        .strictObject({
            column: name.optional(),
            numeric: z.boolean().optional().describe("The column of a chart holds numbers and not categories."),
            genes: z.array(name).min(1).max(3).optional(),
        })
        .optional()
        .describe("One column for the chart of the open table, or one column or 1 to 3 genes for cells."),
    filters: z
        .array(filterInput)
        .max(MAX_VIEW_FILTERS)
        .optional()
        .describe(
            "The rows of a table, or the cells, that show: `values` or a range with `from`, `to`, or both. A filter replaces the filters of its column, and a `column` alone removes them. The filters of the other columns stay.",
        ),
    axes: z.strictObject({ x: axisInput.optional(), y: axisInput.optional() }).optional().describe("The limits of a chart of a table."),
    points: z.array(ViewRowSchema).max(MAX_VIEW_NAMES).optional().describe("The points of a chart that show their name, by the row in the file from 0."),
    sort: z.strictObject({ column: name, descending: z.boolean().optional() }).optional().describe("Table and cells."),
    map: name.optional().describe("The map of cells, for example a UMAP."),
    split: name.optional().describe("One map of cells for each value of the column."),
    page: z.int().min(1).optional(),
    line: z.int().min(1).optional(),
    channels: z.array(z.int().min(0)).max(8).optional().describe("The shown channels of an image."),
    slice: z.int().min(0).optional().describe("The slice of a volume."),
    locus: name.optional().describe("The place in a genome, for example `chr17:7,661,779-7,687,550`."),
});
type ShortView = z.infer<typeof shortViewInput>;
type Control = Exclude<keyof ShortView, "kind">;

const CONTROLS: Readonly<Record<ShortView["kind"], readonly Control[]>> = {
    table: ["form", "sheet", "color", "filters", "axes", "points", "sort"],
    cells: ["form", "map", "color", "split", "filters", "sort"],
    file: ["page", "line"],
    image: ["channels"],
    volume: ["slice"],
    genome: ["locus"],
    structure: [],
};

/** The view of the short form over `open`. The error is a sentence for the agent. */
export function viewOfShort(short: ShortView, open: FileView): Result<FileView, string> {
    const { kind, ...controls } = short;
    const other = Object.entries(controls).find(([control]) => !CONTROLS[kind].some((known) => known === control));
    if (other !== undefined) return err(`a view of the kind ${kind} has no \`${other[0]}\``);
    const base = isOtherSheet(short, open) ? ViewSchema.parse({ kind: "table", source: open.source, sheet: short.sheet }) : open;
    if (!("source" in base)) return err("a view needs a file");
    return changesOf(short, base).andThen((changes) => {
        const parsed = ViewSchema.safeParse({ ...base, ...changes });
        if (!parsed.success) return err(parsed.error.issues.map(({ path, message }) => `${path.join(".")}: ${message}`).join("; "));
        return "source" in parsed.data ? ok(parsed.data) : err("a view needs a file");
    });
}

/** Another sheet has other rows and columns, thus it starts with no state of the open one. */
function isOtherSheet({ sheet }: ShortView, open: FileView): boolean {
    return open.kind === "table" && sheet !== undefined && sheet !== open.sheet;
}

type Changes = Readonly<Record<string, unknown>>;

function changesOf(short: ShortView, base: FileView): Result<Changes, string> {
    switch (base.kind) {
        case "table":
            return tableChanges(short, base);
        case "cells":
            return cellsChanges(short, base);
        case "file": {
            if (short.page !== undefined && short.line !== undefined) return err("give `page` or `line`, and not both");
            if (short.page !== undefined) return ok({ place: { kind: "page", page: short.page } });
            return ok(short.line === undefined ? {} : { place: { kind: "line", line: short.line } });
        }
        case "image":
            return ok(given({ channels: short.channels }));
        case "volume":
            // The place of the person wins over a slice.
            return ok(short.slice === undefined ? {} : { slice: short.slice, place: null });
        case "genome":
            return ok(given({ locus: short.locus }));
        case "structure":
            return ok({});
        default: {
            const unhandled: never = base;
            throw new Error(`unhandled view: ${JSON.stringify(unhandled)}`);
        }
    }
}

function tableChanges(short: ShortView, base: ViewOf<"table">): Result<Changes, string> {
    const { axes } = short;
    return chartColored(short.color, base.chart).andThen((chart) =>
        withFilters(base.filters, short.filters ?? []).map((filters) => ({
            ...given({ form: short.form, sheet: short.sheet }),
            chart,
            look: { ...base.look, hiddenGroups: short.color === undefined ? base.look.hiddenGroups : [] },
            filters,
            axes: { x: { ...base.axes.x, ...given(axes?.x ?? {}) }, y: { ...base.axes.y, ...given(axes?.y ?? {}) } },
            labels: { ...base.labels, ...given({ points: short.points }) },
            table: { ...base.table, ...given({ sort: short.sort && [short.sort] }) },
        })),
    );
}

/** The members of a chart that only give its colors. The `group` of each other type also splits the rows, for example into chromosomes. */
const CHART_COLORS: Partial<Readonly<Record<ViewChartType, readonly ("group" | "color")[]>>> = {
    volcano: ["group", "color"],
    scatter: ["group", "color"],
    embedding: ["group", "color"],
    dotplot: ["color"],
    pca: ["group"],
    histogram: ["group"],
    sankey: ["group"],
};

function chartColored(color: ShortView["color"], chart: ViewOf<"table">["chart"]): Result<unknown, string> {
    if (color === undefined) return ok(chart);
    if (color.column === undefined || color.genes !== undefined) return err("the `color` of a table is one `column`");
    if (chart === null) return err("this view has no chart to color; draw one with `draw_chart`, and show it with `show_user`");
    const member = color.numeric === true ? "color" : "group";
    if (CHART_COLORS[chart.type]?.includes(member) !== true) {
        const kind = color.numeric === true ? "numbers" : "categories";
        return err(
            `the colors of a ${chart.type} chart cannot come from a column of ${kind}; draw another chart with \`draw_chart\`, and show it with \`show_user\``,
        );
    }
    const { group: _group, color: _color, ...rest }: Record<string, unknown> = chart;
    return ok({ ...rest, [member]: color.column });
}

function cellsChanges(short: ShortView, base: ViewOf<"cells">): Result<Changes, string> {
    return cellsColor(short.color, base.color).andThen((color) =>
        withFilters(base.filters, short.filters ?? []).map((filters) => ({
            ...given({ form: short.form, map: short.map, split: short.split, color }),
            // The ends of the scale and the hidden groups are values of the color before.
            range: color === undefined ? base.range : null,
            hiddenGroups: color === undefined ? base.hiddenGroups : [],
            filters,
            table: { ...base.table, ...given({ sort: short.sort && [short.sort] }) },
        })),
    );
}

function cellsColor(color: ShortView["color"], held: ViewOf<"cells">["color"]): Result<Changes | undefined, string> {
    if (color === undefined) return ok(undefined);
    const { column, genes } = color;
    if (column !== undefined && genes === undefined) return ok({ by: "column", column });
    if (column === undefined && genes !== undefined) return ok({ by: "genes", genes, average: held?.by === "genes" && held.average });
    return err("the `color` of cells is one `column` or `genes`");
}

type ShortFilter = z.infer<typeof filterInput>;

/** A filter replaces the filters of its column only, because the short form cannot say each filter of a person. */
function withFilters(held: readonly { readonly kind: string }[], short: readonly ShortFilter[]): Result<unknown[], string> {
    const columns = new Set(short.map(({ column }) => column));
    const kept: unknown[] = held.filter((filter) => !("column" in filter && typeof filter.column === "string" && columns.has(filter.column)));
    for (const filter of short) {
        const written = filterOf(filter);
        if (written.isErr()) return err(written.error);
        if (written.value !== null) kept.push(written.value);
    }
    return ok(kept);
}

function filterOf({ column, values, from, to, exclude = false }: ShortFilter): Result<ViewFilter | null, string> {
    if (values !== undefined) {
        if (from !== undefined || to !== undefined) return err(`the filter of \`${column}\` takes \`values\` or a range, and not both`);
        return ok({ kind: "set", column, values, exclude });
    }
    if (from !== undefined && to !== undefined) return ok({ kind: "range", column, from, to, exclude });
    if (exclude) return err(`\`exclude\` of the filter of \`${column}\` needs \`values\`, or both ends of a range`);
    if (from !== undefined) return ok({ kind: "number", column, test: "greaterThanOrEqual", value: from });
    return ok(to === undefined ? null : { kind: "number", column, test: "lessThanOrEqual", value: to });
}

/** The members with a value, thus an absent control changes nothing. */
function given(members: Changes): Changes {
    return Object.fromEntries(Object.entries(members).filter(([, value]) => value !== undefined));
}
