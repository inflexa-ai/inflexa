import { describe, expect, it } from "bun:test";

import type { TableRegionPlace } from "../../contracts/file-regions.js";
import { ViewSchema, type ViewInput } from "../../contracts/view.js";
import type { ChartRow } from "../chart.js";
import { cellOf, chartRows, regionRows, shownRows, viewColumns, viewTable, type ChartView } from "../view-rows.js";

type TableInput = Extract<ViewInput, { kind: "table" }>;

const SCATTER = { type: "scatter", x: "x", y: "y", label: "name" } as const;

function viewWith(filters: TableInput["filters"], more: Partial<TableInput> = {}): ChartView {
    const view = ViewSchema.parse({ kind: "table", source: { path: "a.csv" }, chart: SCATTER, filters, ...more });
    if (view.kind !== "table" || view.chart === null) throw new Error("the test needs a chart");
    return { ...view, chart: view.chart };
}

const ROWS: readonly ChartRow[] = [
    { name: "a", x: "1", y: "1", group: "NK", note: "First hit" },
    { name: "b", x: "2", y: "-3", group: "NK", note: "second" },
    { name: "c", x: "3", y: "NA", group: "T", note: "" },
    { name: "d", x: "4", y: "4", group: "", note: "first again" },
    { name: "e", x: "5", y: "5", group: "B", note: "NA" },
];
const TABLE = viewTable(["name", "x", "y", "group", "note"], ROWS, false);

const namesOf = (view: ChartView, table = TABLE): string[] =>
    shownRows(view, table)
        ._unsafeUnwrap()
        .map((row) => String(ROWS[row]?.name));

describe("the filters of a view", () => {
    it("scenario: A filter that leaves rows out", () => {
        expect(namesOf(viewWith([{ kind: "set", column: "group", values: ["NK"], exclude: true }]))).toEqual(["c", "d", "e"]);
        expect(namesOf(viewWith([{ kind: "set", column: "group", values: ["NK"] }]))).toEqual(["a", "b"]);
    });

    it.each([
        ["equals", 4, "d"],
        ["notEqual", 4, "abe"],
        ["lessThan", 1, "b"],
        ["lessThanOrEqual", 1, "ab"],
        ["greaterThan", 4, "e"],
        ["greaterThanOrEqual", 4, "de"],
        ["absGreaterThan", 2, "bde"],
        ["absLessThan", 4, "ab"],
    ] as const)("the number test %s %d keeps %s, and never the missing cell", (test, value, kept) => {
        expect(namesOf(viewWith([{ kind: "number", column: "y", test, value }])).join("")).toBe(kept);
    });

    it.each([
        ["contains", "FIRST", "ad"],
        ["notContains", "first", "b"],
        ["equals", "Second", "b"],
        ["notEqual", "second", "ad"],
        ["startsWith", "first", "ad"],
        ["endsWith", "HIT", "a"],
    ] as const)("the text test %s %s keeps %s, with no case and never the missing cell", (test, value, kept) => {
        expect(namesOf(viewWith([{ kind: "text", column: "note", test, value }])).join("")).toBe(kept);
    });

    it("a range and a box hold their ends", () => {
        const ends = { column: "x", from: 2, to: 4 };

        expect(namesOf(viewWith([{ kind: "range", ...ends }]))).toEqual(["b", "c", "d"]);
        const box = { kind: "region", region: { kind: "box", x: ends, y: { column: "y", from: -3, to: 4 } } } as const;
        expect(namesOf(viewWith([box]))).toEqual(["b", "d"]);
        expect(namesOf(viewWith([{ ...box, exclude: true }]))).toEqual(["a", "c", "e"]);
    });

    it("scenario: Leave out one segment", () => {
        const NK = { column: "group", value: "NK" };
        const range = { kind: "range", column: "x", from: 2, to: 4, group: NK } as const;
        const set = { kind: "set" as const, column: "note", values: ["First hit", "first again"], group: NK };

        expect([namesOf(viewWith([range])), namesOf(viewWith([{ ...range, exclude: true }]))]).toEqual([["b"], ["a", "c", "d", "e"]]);
        expect([namesOf(viewWith([set])), namesOf(viewWith([{ ...set, exclude: true }]))]).toEqual([["a"], ["b", "c", "d", "e"]]);
        const blank = { ...range, group: { column: "group", value: null } };
        expect([namesOf(viewWith([blank])), namesOf(viewWith([{ ...blank, exclude: true }]))]).toEqual([["d"], ["a", "b", "c", "e"]]);
        // A column of numbers holds the group as a number, and the view writes it as a text.
        const byNumber = { ...set, values: ["second"], group: { column: "x", value: "2" } };
        expect(namesOf(viewWith([byNumber]))).toEqual(["b"]);
        expect(viewColumns(viewWith([range]))).toContain("group");
    });

    describe("scenario: The elements of some sets", () => {
        // a is in A alone, b in A and B, c in A, B, and C, d in B and C.
        const members = ["a A", "b A", "b B ", "c A", "c B", "c C", "d B", "d C", "e "].map((pair) => ({ gene: pair.slice(0, 1), set: pair.slice(2) }));
        const table = viewTable(["gene", "set"], members, false);
        const chart = { type: "upset", x: "gene", group: "set" } as const;
        const rowsOf = (...filters: NonNullable<TableInput["filters"]>) =>
            shownRows(viewWith(filters, { chart }), table)
                ._unsafeUnwrap()
                .map((row) => `${members[row]?.gene ?? ""}${members[row]?.set.trim() ?? ""}`);
        const sets = (names: string[], more: { exact?: boolean; exclude?: boolean } = {}) => ({
            kind: "sets" as const,
            element: "gene",
            set: "set",
            names,
            ...more,
        });

        it("keeps each row of an element that is in all of them", () => {
            expect(rowsOf(sets(["A", "B"]))).toEqual(["bA", "bB", "cA", "cB", "cC"]);
            expect(rowsOf(sets(["A", "B"], { exact: true }))).toEqual(["bA", "bB"]);
            expect(rowsOf(sets(["A"], { exact: true }))).toEqual(["aA"]);
        });

        it("leaves them out, and keeps an element in no set", () => {
            expect(rowsOf(sets(["A", "B"], { exclude: true }))).toEqual(["aA", "dB", "dC", "e"]);
        });

        it("keeps the filters of other columns apart", () => {
            const swapped = { kind: "sets" as const, element: "set", set: "gene", names: ["a"], exact: false, exclude: false };
            expect(rowsOf(sets(["A"]), swapped, sets(["A"], { exact: true }))).toEqual(["aA"]);
        });

        it("reads the sets from the rows that pass the other filters, in each order of the filters", () => {
            const noC = { kind: "set" as const, column: "set", values: ["C"], exclude: true };
            const both = sets(["A", "B"], { exact: true });

            expect(rowsOf(noC, both)).toEqual(["bA", "bB", "cA", "cB"]);
            expect(rowsOf(both, noC)).toEqual(["bA", "bB", "cA", "cB"]);
        });

        it("reads its two columns", () => {
            expect(viewColumns(viewWith([sets(["A"])])).slice(-2)).toEqual(["gene", "set"]);
        });
    });

    it("a range can remove its rows, and it keeps a row with no number", () => {
        expect(namesOf(viewWith([{ kind: "range", column: "y", from: 1, to: 4, exclude: true }]))).toEqual(["b", "c", "e"]);
    });

    it.each([
        ["both ends", 0.05, 0.3, [0.05, 0.1, 0.3]],
        ["one number", 0.1, 0.1, [0.1]],
        ["a decimal between two cells", 0.051, 0.299, [0.1]],
        ["a negative end", -0.05, 0.05, [-0.05, 0.05]],
    ])("scenario: A value at the end of a range: %s", (_name, from, to, kept) => {
        const cells = [-0.05, 0.05, 0.1, 0.3, 0.30000000000000004, Number.NaN];
        const table = viewTable(
            ["x"],
            cells.map((x) => ({ x })),
            true,
        );
        const shownBy = (filters: TableInput["filters"]) =>
            shownRows(viewWith(filters), table)
                ._unsafeUnwrap()
                .map((row) => cells[row] ?? Number.NaN);

        expect(shownBy([{ kind: "range", column: "x", from, to }])).toEqual(kept);
        // A range with an open end is a number test, thus the two of them together are the range.
        expect(
            shownBy([
                { kind: "number", column: "x", test: "greaterThanOrEqual", value: from },
                { kind: "number", column: "x", test: "lessThanOrEqual", value: to },
            ]),
        ).toEqual(kept);
    });

    it("blank keeps the missing cells, or the others", () => {
        expect(namesOf(viewWith([{ kind: "blank", column: "note" }]))).toEqual(["c", "e"]);
        expect(namesOf(viewWith([{ kind: "blank", column: "note", exclude: true }]))).toEqual(["a", "b", "d"]);
    });

    it("a set of numbers compares the numbers, and each filter must pass", () => {
        const set = { kind: "set" as const, column: "x", values: ["2.0", "4", "none"] };

        expect(namesOf(viewWith([set]))).toEqual(["b", "d"]);
        expect(namesOf(viewWith([set, { kind: "number", column: "y", test: "greaterThan", value: 0 }]))).toEqual(["d"]);
    });

    it("a row is its place and its name", () => {
        const rows = (row: number, name: string) => viewWith([{ kind: "rows", rows: [{ row, name }] }]);

        expect(namesOf(rows(3, "d"))).toEqual(["d"]);
        expect(namesOf(viewWith([{ kind: "rows", rows: [{ row: 3, name: "d" }], exclude: true }]))).toEqual(["a", "b", "c", "e"]);
        expect(shownRows(rows(3, "a"), TABLE)._unsafeUnwrapErr()).toBe('the view names the row 3 as "a", and the file has "d" there; the file changed');
        expect(shownRows(rows(5, "f"), TABLE)._unsafeUnwrapErr()).toBe('the view names the row 5 ("f"), and the file has 5 rows');
    });

    it("a chart with no label column has only the place of a row", () => {
        const rows = (row: number) => viewWith([{ kind: "rows", rows: [{ row, name: "any" }] }], { chart: { type: "scatter", x: "x", y: "y" } });

        expect(namesOf(rows(3))).toEqual(["d"]);
        expect(shownRows(rows(5), TABLE)._unsafeUnwrapErr()).toBe('the view names the row 5 ("any"), and the file has 5 rows');
    });

    it("a test of the wrong kind gives a reason", () => {
        expect(shownRows(viewWith([{ kind: "number", column: "group", test: "equals", value: 1 }]), TABLE)._unsafeUnwrapErr()).toBe(
            'a filter asks for a number in the column group, which holds text such as "NK"',
        );
        expect(shownRows(viewWith([{ kind: "text", column: "x", test: "contains", value: "1" }]), TABLE)._unsafeUnwrapErr()).toStartWith(
            "a filter asks for a text in the column x, which holds numbers",
        );
    });

    it("scenario: A lasso on a volcano plot, and the axes change after it", () => {
        const rows = [
            { name: "in", x: "2", y: "0.001" },
            { name: "out", x: "0.1", y: "0.001" },
        ];
        const table = viewTable(["name", "x", "y"], rows, false);
        const corners: [number, number][] = [
            [0, 1],
            [4, 1],
            [4, 1e-10],
        ];
        const shownIn = (log: boolean, more: Partial<TableInput>) =>
            shownRows(
                viewWith([{ kind: "region", region: { kind: "lasso", x: { column: "x" }, y: { column: "y", log }, corners } }], more),
                table,
            )._unsafeUnwrap();

        const volcano = { type: "volcano", x: "x", y: "y", label: "name" } as const;
        for (const more of [{ chart: volcano }, { chart: SCATTER }, { axes: { y: { log: true } } }]) {
            expect(shownIn(true, more)).toEqual([0]);
            expect(shownIn(false, more)).toEqual([]);
        }
    });
});

describe("the typed columns", () => {
    it("a file with types keeps its texts, and a file with none reads its numbers", () => {
        const rows: ChartRow[] = [{ id: "7", v: 1.5 }, { id: "NA" }];

        const typed = viewTable(["id", "v"], rows, true);
        const read = viewTable(["id"], rows, false);

        expect([...typed.columns.values()].map((column) => [column.kind, cellOf(column, 0), cellOf(column, 1)])).toEqual([
            ["text", "7", undefined],
            ["number", 1.5, undefined],
        ]);
        expect(read.columns.get("id")?.kind).toBe("number");
        expect(shownRows(viewWith([{ kind: "number", column: "id", test: "equals", value: 1 }]), typed)._unsafeUnwrapErr()).toContain('text such as "7"');
    });

    it("keeps the categories of a text column in their order, without a category that means a missing cell", () => {
        const categories = new Map([
            ["arm", ["late", "NA", "early"]],
            ["dose", ["2", "1"]],
        ]);
        const { columns } = viewTable(
            ["arm", "dose"],
            [
                { arm: "early", dose: 1 },
                { arm: "NA", dose: 2 },
            ],
            true,
            categories,
        );

        expect(columns.get("arm")).toStrictEqual({ name: "arm", kind: "text", values: ["early", undefined], categories: ["late", "early"] });
        expect(columns.get("dose")).toEqual({ name: "dose", kind: "number", values: new Float64Array([1, 2]) });
        expect(viewTable(["arm"], [{ arm: "early" }], true, new Map([["arm", ["NA"]]])).columns.get("arm")).not.toHaveProperty("categories");
    });

    it("the rows of the builder leave a missing cell out, and keep a column with the name of the prototype", () => {
        const table = viewTable(["__proto__", "x"], [Object.fromEntries([["__proto__", "a"]]), { x: "2" }], false);

        const [first, second] = chartRows(table, [0, 1]);

        expect(Object.entries(first ?? {})).toEqual([["__proto__", "a"]]);
        expect(second).toEqual({ x: 2 });
    });
});

describe("the rows of a region", () => {
    const placeOf = (rule: TableRegionPlace["rule"]): TableRegionPlace => ({ kind: "table", sheet: null, nameColumn: "name", rule });
    const whole = { rows: 5, of: 5 };
    const named = (...values: string[]) => placeOf({ kind: "values", column: "name", values });

    it("scenario: A region by place", () => {
        const box = placeOf({ kind: "box", x: { column: "x", from: 2, to: 4 }, y: { column: "y", from: -3, to: 4 } });
        expect(regionRows(box, TABLE, 5)).toEqual({ status: "ok", rows: [1, 3], missingNames: [], read: whole });
        const corners: [number, number][] = [
            [0, 0],
            [6, 0],
            [6, 6],
            [0, 6],
        ];
        const axis = { log: false, zero: null };
        const lasso = placeOf({ kind: "lasso", x: { column: "x", ...axis }, y: { column: "y", ...axis }, corners });
        expect(regionRows(lasso, TABLE, 5)).toMatchObject({ rows: [0, 3, 4] });
        const part = placeOf({ kind: "values", column: "name", values: ["a", "d"], group: { column: "group", value: null } });
        expect(regionRows(part, TABLE, 5)).toMatchObject({ rows: [3] });
    });

    it("scenario: One gene less in a new version", () => {
        expect(regionRows(named("a", "gone", "d"), TABLE, 5)).toEqual({ status: "ok", rows: [0, 3], missingNames: ["gone"], read: whole });
    });

    it("scenario: A name in a column of numbers", () => {
        const ids = viewTable(["name"], [{ name: "1" }, { name: "2" }], false);
        expect(regionRows(named("2", "1.0", "x"), ids, 2)).toMatchObject({ rows: [0, 1], missingNames: ["x"] });
    });

    it("scenario: A table that is read in part", () => {
        expect(regionRows(named("a", "z"), TABLE, 900)).toEqual({ status: "ok", rows: [0], missingNames: ["z"], read: { rows: 5, of: 900 } });
        expect(regionRows(named("a"), TABLE, null)).toMatchObject({ read: { rows: 5, of: null } });
    });

    it("scenario: A column that is gone", () => {
        const box = placeOf({ kind: "box", x: { column: "UMAP1", from: 2, to: 4 }, y: { column: "y", from: -3, to: 4 } });
        expect(regionRows(box, TABLE, 5)).toEqual({ status: "absent_columns", columns: ["UMAP1"] });
        const group = placeOf({ kind: "values", column: "name", values: ["a"], group: { column: "batch", value: "1" } });
        expect(regionRows(group, TABLE, 5)).toEqual({ status: "absent_columns", columns: ["batch"] });
        // The names are only for a reader, thus the rows stay.
        expect(regionRows({ ...placeOf(group.rule), nameColumn: "symbol", rule: { kind: "values", column: "name", values: ["a"] } }, TABLE, 5)).toMatchObject({
            rows: [0],
        });
    });

    it("picks nothing where the rule needs numbers and the column holds text", () => {
        const box = placeOf({ kind: "box", x: { column: "group", from: 1, to: 5 }, y: { column: "y", from: 1, to: 5 } });
        const found = regionRows(box, TABLE, 5);
        expect(found.status === "wrong_type" ? found.detail : found.status).toContain("the column group, which holds text");
    });
});
