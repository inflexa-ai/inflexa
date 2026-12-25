import { describe, expect, it } from "bun:test";

import { parseJsonAs } from "../../lib/parse-json.js";
import { lassoTest, MAX_LASSO_CORNERS, ViewSchema, type View, type ViewInput } from "../view.js";

const source = { path: "/a1/runs/r1/T1S1/output/de.csv" };
const table = (members: object): object => ({ kind: "table", source, ...members });
const volcano: ViewInput = {
    kind: "table",
    source,
    chart: { type: "volcano", x: "lfc", y: "padj", label: "gene", thresholds: { significance: 0.05, effect: 1 } },
};

const SQUARE: [number, number][] = [
    [0, 0],
    [4, 0],
    [4, 4],
    [0, 4],
];

function refusalOf(view: object): string {
    const parsed = ViewSchema.safeParse(view);
    return parsed.success ? "accepted" : parsed.error.issues.map(({ path, message }) => `${path.join(".")}: ${message}`).join("; ");
}

describe("a view", () => {
    it("of a table needs its file only, and lets the app pick the chart", () => {
        const view = ViewSchema.parse(table({}));

        expect(view).toMatchObject({ form: null, chart: null, filters: [], selection: null, source: { version: null } });
        expect(ViewSchema.parse(view)).toEqual(view);
    });

    it("of each kind is the same after a second parse", () => {
        const short = {
            table: volcano,
            file: { kind: "file", source, place: { kind: "line", line: 3 } },
            run: { kind: "run", runId: "r1" },
            plan: { kind: "plan", planId: "p1" },
            report: { kind: "report", threadId: "t1" },
            agent: { kind: "agent", threadId: "t1" },
            cells: { kind: "cells", source, color: { by: "genes", genes: ["CD3E", "CD8A"] }, selection: { rule: { kind: "box", x: [0, 1], y: [2, 3] } } },
            image: { kind: "image", source, channels: [0, 2] },
            volume: { kind: "volume", source, window: [-160, 240] },
            genome: { kind: "genome", source, locus: "chr17:7,661,779-7,687,550" },
            structure: { kind: "structure", source, residues: { chain: "A", start: 1, end: 20 } },
        } satisfies Record<View["kind"], ViewInput>;

        for (const view of Object.values(short)) {
            const full = ViewSchema.parse(view);
            expect(full).toMatchObject(view);
            expect(parseJsonAs(JSON.stringify(full), ViewSchema)).toEqual(full);
        }
    });

    it("refuses a member that it does not know, thus nothing is lost without a word", () => {
        expect(refusalOf(table({ rowsPerPage: 5 }))).toContain("rowsPerPage");
        expect(refusalOf(table({ chart: { type: "line", x: "a", y: "b", facet: "c" } }))).toContain("facet");
    });

    it("holds one color column of a point chart, and both ends of an interval", () => {
        expect(refusalOf(table({ chart: { type: "scatter", x: "a", y: "b", group: "c", color: "d" } }))).toContain("one column");
        expect(refusalOf(table({ chart: { type: "bar", x: "a", y: "b", low: "c" } }))).toContain("Give `low` and `high` together.");
    });

    it("scenario: A bin that a person selects", () => {
        const rule = { kind: "range", column: "depth", from: 2, to: 5 } as const;

        const view = ViewSchema.parse(table({ filters: [rule], selection: { rule, count: 12 } }));

        expect(view).toMatchObject({ filters: [rule], selection: { rule, count: 12 } });
    });

    it("scenario: A range with its ends exchanged", () => {
        const rule = { kind: "range", column: "depth", from: 5, to: 2 };

        expect(refusalOf(table({ selection: { rule } }))).toBe("selection.rule.from: `from` is at most `to`.");
        expect(refusalOf(table({ filters: [rule] }))).toBe("filters.0.from: `from` is at most `to`.");
    });

    it("scenario: A histogram with groups", () => {
        const chart = { type: "histogram", x: "depth", group: "arm", arrangement: "overlaid" };

        expect(ViewSchema.parse(table({ chart }))).toMatchObject({ chart });
        expect(ViewSchema.parse(table({ chart: { type: "histogram", x: "depth" } }))).toMatchObject({
            chart: { type: "histogram", x: "depth" },
            look: { samples: null },
        });
        expect(ViewSchema.parse(table({ look: { samples: false } }))).toMatchObject({ look: { samples: false } });
    });

    it("scenario: An unknown arrangement", () => {
        expect(refusalOf(table({ chart: { type: "histogram", x: "depth", arrangement: "beside" } }))).toStartWith("chart.arrangement: ");
    });

    const tests = { dataPath: "/a1/runs/r1/T1S1/output/tests.csv", first: "group1", second: "group2", p: "p.adj" };

    it("scenario: A box plot with a test", () => {
        for (const type of ["box", "bar"]) {
            const chart = { type, x: "arm", y: "value", tests };

            expect(ViewSchema.parse(table({ chart }))).toMatchObject({ chart });
        }
    });

    it("scenario: A category with no group", () => {
        for (const type of ["box", "bar"]) {
            const chart = { type, x: "arm", y: "value", tests: { ...tests, category: "arm" } };

            expect(refusalOf(table({ chart }))).toBe("chart.tests.category: A `category` of a test needs the `group` of the chart.");
            expect(refusalOf(table({ chart: { ...chart, group: "dose" } }))).toBe("accepted");
        }
    });

    it("keeps a lasso in its bound", () => {
        const lasso = (corners: number): object =>
            table({
                selection: {
                    rule: { kind: "lasso", x: { column: "a" }, y: { column: "b" }, corners: Array.from({ length: corners }, (_, at) => [at, at * at]) },
                },
            });

        expect(refusalOf(lasso(MAX_LASSO_CORNERS))).toBe("accepted");
        expect(refusalOf(lasso(MAX_LASSO_CORNERS + 1))).toContain("selection.rule.corners");
        expect(refusalOf(lasso(2))).toContain("selection.rule.corners");
    });

    it("scenario: A lasso with only the columns", () => {
        const view = ViewSchema.parse(table({ selection: { rule: { kind: "lasso", x: { column: "a" }, y: { column: "b" }, corners: SQUARE } } }));

        expect(view).toMatchObject({ selection: { rule: { x: { column: "a", log: false, zero: null }, y: { column: "b", log: false, zero: null } } } });
    });

    it("scenario: A place of 0 that a logarithm does not have", () => {
        const refused = (y: unknown): string => refusalOf(table({ selection: { rule: { kind: "lasso", x: { column: "a" }, y, corners: SQUARE } } }));

        expect(refused({ column: "p", log: true, zero: 1e-12 })).toBe("accepted");
        expect(refused({ column: "p", log: true, zero: 0 })).toContain("selection.rule.y.zero: Too small");
        expect(refused("p")).toContain("selection.rule.y: Invalid input: expected object");
    });

    it("scenario: The plane of a volume", () => {
        const volume = (members: object): object => ({ kind: "volume", source, ...members });

        expect(ViewSchema.parse(volume({}))).toMatchObject({ kind: "volume", plane: "axial" });
        for (const plane of ["axial", "coronal", "sagittal"]) expect(ViewSchema.parse(volume({ plane }))).toMatchObject({ plane });
        expect(refusalOf(volume({ plane: "oblique" }))).toStartWith("plane: Invalid option");
    });

    it("scenario: The table of the cells", () => {
        const state = { sort: [{ column: "n_genes", descending: true }], hidden: ["barcode"], search: "T cell" };
        const cells = { kind: "cells", source, form: "both", table: state } as const;

        expect(ViewSchema.parse(cells)).toMatchObject(cells);
        expect(ViewSchema.parse({ ...cells, table: { search: "T cell" } })).toMatchObject({ table: { sort: [], hidden: [], search: "T cell" } });
        expect(refusalOf({ ...cells, form: "map" })).toContain("form");
    });

    it("scenario: An earlier view of cells", () => {
        const view = ViewSchema.parse({ kind: "cells", source, filters: [{ map: "X_umap", region: { kind: "box", x: [0, 1], y: [2, 3] } }] });

        expect(view).toMatchObject({ form: null, table: { sort: [], hidden: [], search: null }, filters: [{ kind: "region", map: "X_umap", exclude: false }] });
    });

    it("scenario: A region and a column", () => {
        const filters = [
            {
                kind: "region",
                map: "X_umap",
                region: {
                    kind: "lasso",
                    corners: [
                        [0, 0],
                        [1, 0],
                        [1, 1],
                    ],
                },
                exclude: true,
            },
            { kind: "number", column: "n_genes", test: "greaterThanOrEqual", value: 200 },
            { kind: "range", column: "pct_mito", from: 0, to: 5 },
            { kind: "text", column: "sample", test: "startsWith", value: "P1" },
            { kind: "blank", column: "cell_type", exclude: true },
            { kind: "set", column: "cell_type", values: ["B", "NK"], exclude: false },
        ];

        expect(ViewSchema.parse({ kind: "cells", source, filters })).toMatchObject({ filters });
    });

    it("scenario: One cell in the table", () => {
        const selection = { rule: { kind: "row", row: 41, name: "AAACCTG-1" }, count: 1, names: ["AAACCTG-1"] };
        const refused = (rule: object): string => refusalOf({ kind: "cells", source, selection: { rule } });

        expect(ViewSchema.parse({ kind: "cells", source, selection })).toMatchObject({ selection });
        expect(refused({ kind: "row", name: "AAACCTG-1" })).toContain("selection.rule.row");
        expect(refused({ kind: "row", row: 0, name: "AAACCTG-1" })).toBe("accepted");
        expect(refused({ kind: "row", row: -1, name: "AAACCTG-1" })).toBe("selection.rule.row: Too small: expected number to be >=0");
        const others = [
            { kind: "column", column: "n_genes" },
            { kind: "cell", row: 1, name: "AAACCTG-1", column: "n_genes" },
            { kind: "values", column: "cell_type", values: ["B"] },
        ];
        for (const rule of others) expect(refused(rule)).toContain("selection.rule.kind: Invalid discriminator value");
    });

    it("scenario: A list of rows", () => {
        const refused = (filter: object): string => refusalOf({ kind: "cells", source, filters: [filter] });

        expect(refused({ kind: "rows", rows: [{ row: 1, name: "AAAC" }] })).toContain("filters.0.kind: Invalid discriminator value");
        const corners = [
            [0, 0],
            [1, 0],
            [1, 1],
        ];
        const region = (rule: object): string => refused({ kind: "region", map: "X_umap", region: rule });
        expect(region({ kind: "lasso", corners })).toBe("accepted");
        expect(region({ kind: "lasso", x: "a", y: "b", corners })).toBe('filters.0.region: Unrecognized keys: "x", "y"');
        const side = { column: "a", from: 0, to: 1 };
        for (const axis of ["x", "y"]) expect(region({ kind: "box", x: side, y: side })).toContain(`filters.0.region.${axis}: Invalid input: expected tuple`);
    });

    it("takes no limits of an axis in the wrong order", () => {
        expect(refusalOf(table({ axes: { x: { min: 2, max: 1 } } }))).toContain("`min` is less than `max`.");
        expect(refusalOf(table({ axes: { x: { min: 2 } } }))).toBe("accepted");
    });
});

describe("the test of a lasso", () => {
    type Axis = { readonly log?: boolean; readonly zero?: number };

    function lassoOf(corners: [number, number][], x: Axis, y: Axis): (x: number, y: number) => boolean {
        const rule = { kind: "lasso", x: { column: "x", ...x }, y: { column: "y", ...y }, corners } as const;
        const view = ViewSchema.parse({ kind: "table", source, selection: { rule } } satisfies ViewInput);
        if (view.kind !== "table" || view.selection?.rule.kind !== "lasso") throw new Error("the test needs a lasso");
        return lassoTest(view.selection.rule);
    }

    it("on linear axes holds the points between its lines, and none at a missing value", () => {
        // A square with a notch from the top.
        const holds = lassoOf([...SQUARE.slice(0, 3), [2, 1], [0, 4]], {}, {});

        expect([holds(0.5, 1), holds(2, 0.5), holds(2, 3), holds(5, 1), holds(-1, 1)]).toEqual([true, true, false, false, false]);
        expect([holds(Number.NaN, 1), holds(1, Number.NaN)]).toEqual([false, false]);
    });

    it("holds the points between lines of very large numbers", () => {
        const corners: [number, number][] = [
            [0, -1e200],
            [1e200, 1e200],
            [-1e200, 1e200],
        ];
        const holds = lassoOf(corners, {}, {});

        expect([holds(0, 0), holds(9e199, 0), holds(-9e199, 0)]).toEqual([true, false, false]);
    });

    it("has straight lines on the axis that it names", () => {
        // On the logarithm, the line from the first corner to the last one passes the point (10, 0.1) on its other side.
        const acrossX: [number, number][] = [
            [1, 0],
            [1_000, 0],
            [1_000, 1],
        ];
        const acrossY = acrossX.map(([a, b]): [number, number] => [b, a]);

        expect([lassoOf(acrossX, { log: true }, {})(10, 0.1), lassoOf(acrossX, {}, {})(10, 0.1)]).toEqual([true, false]);
        expect([lassoOf(acrossY, {}, { log: true })(0.1, 10), lassoOf(acrossY, {}, {})(0.1, 10)]).toEqual([true, false]);
    });

    it("scenario: A p value of 0", () => {
        const corners: [number, number][] = [
            [0, 1e-10],
            [4, 1e-10],
            [4, 1e-14],
            [0, 1e-14],
        ];

        expect(lassoOf(corners, {}, { log: true, zero: 1e-12 })(1, 0)).toBe(true);
        expect(lassoOf(corners, {}, { log: true, zero: 1e-20 })(1, 0)).toBe(false);
        expect(lassoOf(corners, {}, { log: true })(1, 0)).toBe(false);
        expect(lassoOf(corners, {}, { log: true, zero: 1e-12 })(1, -1)).toBe(false);
        // A linear axis has a place for 0.
        expect(lassoOf([...SQUARE.slice(2), [0, -4], [4, -4]], {}, { log: false, zero: 100 })(1, 0)).toBe(true);

        const acrossX = lassoOf(
            corners.map(([a, b]) => [b, a]),
            { log: true, zero: 1e-12 },
            {},
        );
        expect([acrossX(0, 1), acrossX(-1, 1), acrossX(1e-20, 1)]).toEqual([true, false, false]);
    });

    it.each([0, -5])("scenario: A corner past the end of a logarithm, at %d", (end) => {
        const corners: [number, number][] = [
            [0, 1e-10],
            [4, 1e-10],
            [4, end],
            [0, end],
        ];
        const holds = lassoOf(corners, {}, { log: true });

        expect([holds(1, 1e-300), holds(1, 1e-11), holds(1, 1e-9), holds(1, 0)]).toEqual([true, true, false, false]);
        expect([holds(-1, 1e-300), holds(5, 1e-300)]).toEqual([false, false]);
        expect(lassoOf(corners, {}, { log: true, zero: 1e-12 })(1, 0)).toBe(true);
    });
});
