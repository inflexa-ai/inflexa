/**
 * The rows of a table that a view shows: the typed columns of the file, and the filters of the view over them.
 *
 * Browser-safe: a web client filters its own table with the same rules.
 */

import { err, ok, type Result } from "neverthrow";

import type { TableRegionPlace } from "../contracts/file-regions.js";
import { readTableCell } from "../contracts/table-cell.js";
import { isInRange, lassoTest, type ViewChart, type ViewFilter, type ViewGroup, type ViewOf, type ViewRegion, type ViewRow } from "../contracts/view.js";
import { nullProtoRecord } from "../lib/null-proto.js";
import type { ChartRow } from "./chart.js";
import { cutText } from "../lib/text.js";

/**
 * One column of a table. A missing cell is `NaN` in a column of numbers, and `undefined` in a column of text. `categories`
 * holds each category of the file in its order, also one with no row. It is absent for a column with no categories.
 */
export type ViewColumn =
    | { readonly name: string; readonly kind: "number"; readonly values: Float64Array }
    | { readonly name: string; readonly kind: "text"; readonly values: readonly (string | undefined)[]; readonly categories?: readonly string[] };

export type ViewTable = { readonly rowCount: number; readonly columns: ReadonlyMap<string, ViewColumn> };

/** A view of a table whose chart is known. */
export type ChartView = ViewOf<"table"> & { readonly chart: ViewChart };

/**
 * The typed columns of decoded rows. `hasTypes` says that the format of the file has types, as Parquet and JSON have: a
 * text there is text, also when it looks like a number. `categories` holds the ones of a column, by its name.
 */
export function viewTable(
    names: readonly string[],
    rows: readonly ChartRow[],
    hasTypes: boolean,
    categories: ReadonlyMap<string, readonly string[]> = new Map(),
    textColumns?: ReadonlySet<string>,
): ViewTable {
    const withCategories = (column: ViewColumn): ViewColumn => {
        const stored = (categories.get(column.name) ?? []).filter((text) => !isMissing(text));
        return column.kind === "text" && stored.length > 0 ? { ...column, categories: stored } : column;
    };
    return {
        rowCount: rows.length,
        columns: new Map(names.map((name) => [name, withCategories(columnOf(name, rows, hasTypes, textColumns?.has(name) ?? false))])),
    };
}

const isMissing = (text: string): boolean => readTableCell(text).kind === "missing";

function columnOf(name: string, rows: readonly ChartRow[], hasTypes: boolean, literalText: boolean): ViewColumn {
    const cellAt = (index: number): string | number | undefined => {
        const row = rows[index];
        return row !== undefined && Object.hasOwn(row, name) ? row[name] : undefined;
    };
    if (literalText) return { name, kind: "text", values: textsOf(rows.length, cellAt, true) };
    const numbers = new Float64Array(rows.length);
    for (let index = 0; index < rows.length; index += 1) {
        const cell = cellAt(index);
        const read = typeof cell === "string" ? readTableCell(cell) : undefined;
        if (typeof cell === "number") numbers[index] = cell;
        else if (read === undefined || read.kind === "missing") numbers[index] = Number.NaN;
        else if (read.kind === "number" && !hasTypes) numbers[index] = read.value;
        else return { name, kind: "text", values: textsOf(rows.length, cellAt, false) };
    }
    return { name, kind: "number", values: numbers };
}

function textsOf(count: number, cellAt: (index: number) => string | number | undefined, literalText: boolean): (string | undefined)[] {
    return Array.from({ length: count }, (_, index) => {
        const cell = cellAt(index);
        return cell === undefined || (!literalText && typeof cell === "string" && isMissing(cell)) ? undefined : String(cell);
    });
}

/** The rows as the chart builder reads them. A missing cell leaves its row. */
export function chartRows({ columns }: ViewTable, indexes: readonly number[]): ChartRow[] {
    return indexes.map((index) => {
        // A column can have the name of a member of each object, for example `constructor`.
        const row: ChartRow = nullProtoRecord();
        for (const column of columns.values()) {
            const value = cellOf(column, index);
            if (value !== undefined) row[column.name] = value;
        }
        return row;
    });
}

export function cellOf(column: ViewColumn, index: number): string | number | undefined {
    const value = column.values[index];
    return typeof value === "number" && Number.isNaN(value) ? undefined : value;
}

type ChartParts = {
    readonly type: ViewChart["type"];
    readonly trees: Extract<ViewChart, { type: "heatmap" }>["trees"];
    readonly thresholds: { readonly significance: number; readonly effect?: number } | undefined;
    readonly arrangement: Extract<ViewChart, { type: "histogram" }>["arrangement"];
    readonly tests: Extract<ViewChart, { type: "bar" | "box" }>["tests"];
    readonly donut: boolean | undefined;
    readonly genes: readonly string[] | undefined;
    readonly orientation: Extract<ViewChart, { type: "bar" }>["orientation"];
    readonly track: Extract<ViewChart, { type: "lollipop" }>["track"];
    /** The members that name a column of the table. */
    readonly encoding: Readonly<Record<string, string | string[] | undefined>>;
};

export function chartParts(chart: ViewChart): ChartParts {
    const absent = {
        trees: undefined,
        thresholds: undefined,
        arrangement: undefined,
        tests: undefined,
        track: undefined,
        donut: undefined,
        genes: undefined,
        orientation: undefined,
        eventIs: undefined,
        positive: undefined,
        aggregate: undefined,
    };
    const {
        type,
        trees,
        thresholds,
        arrangement,
        tests,
        track,
        donut,
        genes,
        orientation,
        eventIs: _eventIs,
        positive: _positive,
        aggregate: _aggregate,
        ...encoding
    } = { ...absent, ...chart };
    return { type, trees, thresholds, arrangement, tests, track, donut, genes, orientation, encoding };
}

/** The columns that a chart reads from its table, without the ones of its trees and of its tests. */
export function chartColumns(chart: ViewChart): string[] {
    return [...new Set(Object.values(chartParts(chart).encoding).flatMap((member) => member ?? []))];
}

/** The columns that a view reads: the ones of its chart, and the ones of its filters. */
export function viewColumns({ chart, filters }: ChartView): string[] {
    return [...new Set([...chartColumns(chart), ...filters.flatMap(filterColumns)])];
}

export function filterColumns(filter: ViewFilter): string[] {
    switch (filter.kind) {
        case "number":
        case "text":
        case "blank":
            return [filter.column];
        case "range":
        case "set":
            return filter.group === undefined ? [filter.column] : [filter.column, filter.group.column];
        case "rows":
            return [];
        case "region":
            return [filter.region.x.column, filter.region.y.column];
        case "sets":
            return [filter.element, filter.set];
        default: {
            const unhandled: never = filter;
            throw new Error(`unhandled filter: ${JSON.stringify(unhandled)}`);
        }
    }
}

type Passes = (index: number) => boolean;

/** The places of the rows that pass each filter of the view. The error is a sentence for the reader of a refusal. */
export function shownRows(view: ChartView, table: ViewTable): Result<number[], string> {
    const tests: Passes[] = [];
    const ofSets: SetsFilter[] = [];
    for (const filter of view.filters) {
        if (filter.kind === "sets") {
            ofSets.push(filter);
            continue;
        }
        const test = testOf(filter, view, table);
        if (test.isErr()) return err(test.error);
        tests.push(test.value);
    }
    const passing: number[] = [];
    for (let index = 0; index < table.rowCount; index += 1) if (tests.every((passes) => passes(index))) passing.push(index);
    // The sets of an element are the ones of the chart, thus of the rows that pass each other filter.
    const memberships = new Map<string, Memberships>();
    const setTests = ofSets.map((filter) => {
        const columns = JSON.stringify([filter.element, filter.set]);
        const known = memberships.get(columns) ?? membershipsOf(filter, table, passing);
        memberships.set(columns, known);
        return setsTest(filter, table, known);
    });
    return ok(setTests.length === 0 ? passing : passing.filter((index) => setTests.every((passes) => passes(index))));
}

type SetsFilter = Extract<ViewFilter, { kind: "sets" }>;

/** The sets of each element. */
type Memberships = ReadonlyMap<string, ReadonlySet<string>>;

const nameAt = (column: ViewColumn, index: number): string => String(cellOf(column, index) ?? "").trim();

/** `rows` are the ones that say in which sets an element is. */
function membershipsOf({ element, set }: SetsFilter, table: ViewTable, rows: readonly number[]): Memberships {
    const [elements, sets] = [readColumn(table, element), readColumn(table, set)];
    const setsOf = new Map<string, Set<string>>();
    for (const index of rows) {
        const [name, setName] = [nameAt(elements, index), nameAt(sets, index)];
        if (name === "" || setName === "") continue;
        const held = setsOf.get(name) ?? new Set<string>();
        held.add(setName);
        setsOf.set(name, held);
    }
    return setsOf;
}

/** The rows of each element that is in all of the named sets. */
function setsTest({ element, names, exact, exclude }: SetsFilter, table: ViewTable, setsOf: Memberships): Passes {
    const elements = readColumn(table, element);
    const wanted = names.map((name) => name.trim());
    return unless(exclude, (index) => {
        const held = setsOf.get(nameAt(elements, index));
        return held !== undefined && wanted.every((name) => held.has(name)) && (!exact || held.size === wanted.length);
    });
}

function testOf(filter: Exclude<ViewFilter, SetsFilter>, view: ChartView, table: ViewTable): Result<Passes, string> {
    switch (filter.kind) {
        case "number":
            return numbersOf(table, filter.column).map(({ values }) => numberTest(filter, values));
        case "range":
            return numbersOf(table, filter.column).map(({ values }) =>
                unless(
                    filter.exclude,
                    inGroup(filter.group, table, (index) => isInRange(at(values, index), filter)),
                ),
            );
        case "text":
            return textsIn(table, filter.column).map(({ values }) => textTest(filter, values));
        case "blank":
            return columnIn(table, filter.column).map((column) => unless(filter.exclude, (index) => cellOf(column, index) === undefined));
        case "set":
            return columnIn(table, filter.column).map((column) => unless(filter.exclude, inGroup(filter.group, table, setTest(column, filter.values))));
        case "rows":
            return rowsTest(filter.rows, view, table).map((passes) => unless(filter.exclude, passes));
        case "region":
            return regionTest(filter.region, table).map((passes) => unless(filter.exclude, passes));
        default: {
            const unhandled: never = filter;
            throw new Error(`unhandled filter: ${JSON.stringify(unhandled)}`);
        }
    }
}

const unless = (exclude: boolean, matches: Passes): Passes => (exclude ? (index) => !matches(index) : matches);

/** The matches that are also in one group of the chart. */
function inGroup(group: ViewGroup | undefined, table: ViewTable, matches: Passes): Passes {
    if (group === undefined) return matches;
    const column = readColumn(table, group.column);
    const isIn: Passes = group.value === null ? (index) => cellOf(column, index) === undefined : setTest(column, [group.value]);
    return (index) => isIn(index) && matches(index);
}

/** The number at a place, and `NaN` for a missing cell, which fails each comparison but `!==`. */
const at = (values: Float64Array, index: number): number => values[index] ?? Number.NaN;

function numberTest({ test, value }: Extract<ViewFilter, { kind: "number" }>, values: Float64Array): Passes {
    switch (test) {
        case "equals":
            return (index) => at(values, index) === value;
        case "notEqual":
            return (index) => !Number.isNaN(at(values, index)) && at(values, index) !== value;
        case "lessThan":
            return (index) => at(values, index) < value;
        case "lessThanOrEqual":
            return (index) => at(values, index) <= value;
        case "greaterThan":
            return (index) => at(values, index) > value;
        case "greaterThanOrEqual":
            return (index) => at(values, index) >= value;
        case "absGreaterThan":
            return (index) => Math.abs(at(values, index)) > value;
        case "absLessThan":
            return (index) => Math.abs(at(values, index)) < value;
        default: {
            const unhandled: never = test;
            throw new Error(`unhandled number test: ${JSON.stringify(unhandled)}`);
        }
    }
}

function textTest({ test, value }: Extract<ViewFilter, { kind: "text" }>, values: readonly (string | undefined)[]): Passes {
    const wanted = value.toLowerCase();
    const onText =
        (matches: (text: string) => boolean): Passes =>
        (index) => {
            const text = values[index];
            return text !== undefined && matches(text.toLowerCase());
        };
    switch (test) {
        case "contains":
            return onText((text) => text.includes(wanted));
        case "notContains":
            return onText((text) => !text.includes(wanted));
        case "equals":
            return onText((text) => text === wanted);
        case "notEqual":
            return onText((text) => text !== wanted);
        case "startsWith":
            return onText((text) => text.startsWith(wanted));
        case "endsWith":
            return onText((text) => text.endsWith(wanted));
        default: {
            const unhandled: never = test;
            throw new Error(`unhandled text test: ${JSON.stringify(unhandled)}`);
        }
    }
}

/** A value of a set is a text in the view, thus a column of numbers compares the number that the text writes. */
export function setTest(column: ViewColumn, wanted: readonly string[]): Passes {
    if (column.kind === "text") {
        const texts = new Set(wanted);
        return (index) => {
            const text = column.values[index];
            return text !== undefined && texts.has(text);
        };
    }
    const numbers = new Set(wanted.flatMap((text) => numberIn(text) ?? []));
    return (index) => numbers.has(at(column.values, index));
}

function numberIn(text: string): number | undefined {
    const cell = readTableCell(text);
    return cell.kind === "number" ? cell.value : undefined;
}

/** The named rows of a view, after a check of each name against the file. */
export function checkedRows(rows: readonly ViewRow[], { chart }: ChartView, table: ViewTable): Result<readonly ViewRow[], string> {
    const names = "label" in chart && chart.label !== undefined ? readColumn(table, chart.label) : undefined;
    for (const { row, name } of rows) {
        if (row >= table.rowCount) return err(`the view names the row ${String(row)} ("${name}"), and the file has ${String(table.rowCount)} rows`);
        const found = names === undefined ? name : String(cellOf(names, row) ?? "");
        if (found !== name) return err(`the view names the row ${String(row)} as "${name}", and the file has "${found}" there; the file changed`);
    }
    return ok(rows);
}

function rowsTest(rows: readonly ViewRow[], view: ChartView, table: ViewTable): Result<Passes, string> {
    return checkedRows(rows, view, table).map((checked) => {
        const places = new Set(checked.map(({ row }) => row));
        return (index) => places.has(index);
    });
}

function regionTest(region: ViewRegion, table: ViewTable): Result<Passes, string> {
    const x = numbersOf(table, region.x.column);
    if (x.isErr()) return err(x.error);
    const y = numbersOf(table, region.y.column);
    if (y.isErr()) return err(y.error);
    const xs = x.value.values;
    const ys = y.value.values;
    if (region.kind === "box") {
        const { x: across, y: up } = region;
        return ok((index) => isInRange(at(xs, index), across) && isInRange(at(ys, index), up));
    }
    const isIn = lassoTest(region);
    return ok((index) => isIn(at(xs, index), at(ys, index)));
}

/** The columns that pick the rows of a region. */
export function ruleColumns({ rule }: TableRegionPlace): string[] {
    if (rule.kind === "box" || rule.kind === "lasso") return [rule.x.column, rule.y.column];
    return rule.group === undefined ? [rule.column] : [rule.column, rule.group.column];
}

/**
 * The rows of a region in the rows of its file that `table` holds. The count is complete only when `read.rows` is
 * `read.of`: then `missingNames` are gone from the file, and else the rest of the file can hold them.
 */
export type RegionRows =
    | {
          readonly status: "ok";
          readonly rows: number[];
          readonly missingNames: string[];
          readonly read: { readonly rows: number; readonly of: number | null };
      }
    | { readonly status: "absent_columns"; readonly columns: string[] }
    | { readonly status: "wrong_type"; readonly detail: string };

/** `totalRows` is the count of the rows of the file, or null when the caller does not know it. */
export function regionRows(place: TableRegionPlace, table: ViewTable, totalRows: number | null): RegionRows {
    const { rule } = place;
    const absent = [...new Set(ruleColumns(place))].filter((name) => !table.columns.has(name));
    if (absent.length > 0) return { status: "absent_columns", columns: absent };
    const test = ruleTest(rule, table);
    if (test.isErr()) return { status: "wrong_type", detail: test.error };
    const rows: number[] = [];
    for (let index = 0; index < table.rowCount; index += 1) if (test.value(index)) rows.push(index);
    const missingNames = rule.kind === "values" ? missingFrom(rule.values, readColumn(table, rule.column), rows) : [];
    return { status: "ok", rows, missingNames, read: { rows: table.rowCount, of: totalRows } };
}

/** What a reader needs of the rows of a region: the count, and the first names. */
export type RegionCount =
    | {
          readonly status: "ok";
          readonly count: number;
          readonly names: string[];
          readonly missing: { readonly count: number; readonly names: string[] };
          readonly read: { readonly rows: number; readonly of: number | null };
      }
    /** The file has no sheet of the name. */
    | { readonly status: "absent_sheet"; readonly sheet: string }
    | Exclude<RegionRows, { status: "ok" }>;

/** The most characters of a name, because a cell of a table can hold any text. */
export const ROW_NAME_CHARS = 200;

export function regionCount(place: TableRegionPlace, table: ViewTable, totalRows: number | null, mostNames: number): RegionCount {
    const found = regionRows(place, table, totalRows);
    if (found.status !== "ok") return found;
    const column = place.nameColumn === null ? undefined : table.columns.get(place.nameColumn);
    const names: string[] = [];
    for (const row of column === undefined ? [] : found.rows) {
        if (names.length === mostNames) break;
        const name = column === undefined ? undefined : cellOf(column, row);
        if (name !== undefined) names.push(cutText(String(name), ROW_NAME_CHARS));
    }
    const missing = { count: found.missingNames.length, names: found.missingNames.slice(0, mostNames) };
    return { status: "ok", count: found.rows.length, names, missing, read: found.read };
}

function ruleTest(rule: TableRegionPlace["rule"], table: ViewTable): Result<Passes, string> {
    switch (rule.kind) {
        case "box":
        case "lasso":
            return regionTest(rule, table);
        case "values":
            return ok(inGroup(rule.group, table, setTest(readColumn(table, rule.column), rule.values)));
        default: {
            const unhandled: never = rule;
            throw new Error(`unhandled rule: ${JSON.stringify(unhandled)}`);
        }
    }
}

export const allRows = ({ rowCount }: ViewTable): number[] => Array.from({ length: rowCount }, (_, index) => index);

/** The names that no picked row holds. A column of numbers holds the number that a name writes. */
export function missingFrom(names: readonly string[], column: ViewColumn, rows: readonly number[]): string[] {
    const held = new Set(rows.flatMap((row) => cellOf(column, row) ?? []));
    return names.filter((name) => {
        const cell = column.kind === "number" ? numberIn(name) : name;
        return cell === undefined || !held.has(cell);
    });
}

function readColumn(table: ViewTable, name: string): ViewColumn {
    const column = table.columns.get(name);
    // The read refuses a column that the file does not have, thus a missing one here is a fault of the caller.
    if (column === undefined) throw new Error(`the table was read without the column ${name}`);
    return column;
}

const columnIn = (table: ViewTable, name: string): Result<ViewColumn, string> => ok(readColumn(table, name));

function numbersOf(table: ViewTable, name: string): Result<Extract<ViewColumn, { kind: "number" }>, string> {
    return columnIn(table, name).andThen((column) =>
        column.kind === "number" ? ok(column) : err(`a filter asks for a number in the column ${name}, which holds text such as "${sampleOf(column)}"`),
    );
}

function textsIn(table: ViewTable, name: string): Result<Extract<ViewColumn, { kind: "text" }>, string> {
    return columnIn(table, name).andThen((column) =>
        column.kind === "text" ? ok(column) : err(`a filter asks for a text in the column ${name}, which holds numbers; use a number test, a range, or a set`),
    );
}

const SAMPLE_CHARS = 40;

/** The first cell that is no number, short enough for one sentence. A file with types can hold only texts that look like numbers. */
function sampleOf({ values }: Extract<ViewColumn, { kind: "text" }>): string {
    const texts = values.filter((value) => value !== undefined);
    return cutText(texts.find((text) => readTableCell(text).kind === "text") ?? texts[0] ?? "", SAMPLE_CHARS);
}
