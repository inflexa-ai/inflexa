/**
 * The rules that pick rows of a table by what the rows are: the numbers of two columns, a range of one column, or names.
 * A selection of a view, a filter, and a saved region take the same rules.
 *
 * Browser-safe: imports only `zod`.
 */

import { z } from "zod";

export const MAX_LASSO_CORNERS = 64;
/** The rows that one filter names, and the values of one filter. */
export const MAX_FILTER_ITEMS = 100;

/** The names of a selection, of the labels, and of the values of a column. */
export const MAX_VIEW_NAMES = 50;

// A refinement and not `min(1)`: the tools of each request carry this schema many times, and `minLength` tells a model nothing.
export const nonEmpty = z.string().refine((text) => text !== "", "Give a text that is not empty.");
/** The most genes that an oncoprint draws with a name for each. */
export const MAX_NAMED_GENES = 60;

/** The genes that an oncoprint draws, in their order. */
export const GeneNamesSchema = z
    .array(nonEmpty)
    .min(1)
    .max(MAX_NAMED_GENES)
    .refine((names) => new Set(names).size === names.length, "a gene stands two times");

export const column = (text?: string): z.ZodString => (text === undefined ? nonEmpty : nonEmpty.describe(text));
export const listOf = <Item extends z.ZodType>(item: Item, most: number): z.ZodDefault<z.ZodArray<Item>> => z.array(item).max(most).default([]);
export const orNull = <Schema extends z.ZodType>(schema: Schema): z.ZodDefault<z.ZodNullable<Schema>> => schema.nullable().default(null);

const corner = z.tuple([z.number(), z.number()]);
export const lassoCorners = z.array(corner).min(3).max(MAX_LASSO_CORNERS);

export const RANGE_ENDS = { message: "`from` is at most `to`.", path: ["from"] };
export const isRising = ({ from, to }: { readonly from: number; readonly to: number }): boolean => from <= to;
const rangeMembers = { column: column(), from: z.number(), to: z.number() };
const columnRange = z.strictObject(rangeMembers).refine(isRising, RANGE_ENDS);
/** Absent and not null, thus a rule with no group keeps the members of a filter with no group. */
export const group = z
    .strictObject({ column: column(), value: z.string().nullable().describe("Null: rows with no value.") })
    .optional()
    .describe("One group of the chart.");
export const partRange = { kind: z.literal("range").describe("Both ends count."), ...rangeMembers, group };
export const rangeRule = z.strictObject(partRange).refine(isRising, RANGE_ENDS);

/** The rows whose numbers in two columns are in both ranges, with the ends in them. The numbers are the ones of the columns, also where the axis draws a logarithm. */
export const boxRule = z.strictObject({ kind: z.literal("box"), x: columnRange, y: columnRange });

/** An axis on which a person drew a lasso, because the rows inside it must stay the same when the chart takes other axes. */
const lassoAxis = z.strictObject({
    column: column(),
    log: z.boolean().default(false).describe("The axis draws the logarithm, as for a p value."),
    zero: orNull(z.number().positive()).describe("Where a logarithm draws a 0. Null is no place."),
});

/** The rows inside a line around them. A corner holds the numbers of the two columns, and the line between two corners is straight on the axes of the rule. */
export const lassoRule = z.strictObject({ kind: z.literal("lasso"), x: lassoAxis, y: lassoAxis, corners: lassoCorners });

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

/** The rule of a range and of each side of a box: both ends are in it. A missing number is in no range. */
export function isInRange(value: number, { from, to }: { readonly from: number; readonly to: number }): boolean {
    return value >= from && value <= to;
}

/** The rows whose value in the column is one of the values. */
// oxlint-disable-next-line typescript/explicit-function-return-type -- the shape of the schema is the type.
export const valuesRule = (most: number) =>
    z.strictObject({ kind: z.literal("values"), column: column(), values: z.array(z.string()).min(1).max(most), group });

/** The most sets that an UpSet chart draws. Each set takes one row of its matrix, and the rows of twelve sets hold one line of the column-export text each. */
export const UPSET_SET_LIMIT = 12;

/** The elements of an UpSet chart by the sets that hold them, thus an intersection of any size has one length. A name compares without the spaces around it. */
export const setsMembers = {
    kind: z.literal("sets").describe("The UpSet elements in each set of `names`."),
    element: column(),
    set: column(),
    names: z
        .array(nonEmpty)
        .min(1)
        .max(UPSET_SET_LIMIT)
        .refine((names) => new Set(names.map((name) => name.trim())).size === names.length, "a set stands two times"),
    exact: z.boolean().default(false).describe("And in no other set."),
};

/** The rows of one group of a chart. */
export type ViewGroup = NonNullable<z.infer<typeof group>>;

/** A row by its place in the file, from 0, with the name that proves it, because two rows can have one name. */
export const ViewRowSchema = z.strictObject({ row: z.int().min(0), name: z.string() });
export type ViewRow = z.infer<typeof ViewRowSchema>;
