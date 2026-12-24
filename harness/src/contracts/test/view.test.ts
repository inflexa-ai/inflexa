import { describe, expect, it } from "bun:test";

import { parseJsonAs } from "../../lib/parse-json.js";
import { MAX_LASSO_CORNERS, ViewSchema, type View, type ViewInput } from "../view.js";

const source = { path: "/a1/runs/r1/T1S1/output/de.csv" };
const table = (members: object): object => ({ kind: "table", source, ...members });
const volcano: ViewInput = {
    kind: "table",
    source,
    chart: { type: "volcano", x: "lfc", y: "padj", label: "gene", thresholds: { significance: 0.05, effect: 1 } },
};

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
            table({ selection: { rule: { kind: "lasso", x: "a", y: "b", corners: Array.from({ length: corners }, (_, at) => [at, at * at]) } } });

        expect(refusalOf(lasso(MAX_LASSO_CORNERS))).toBe("accepted");
        expect(refusalOf(lasso(MAX_LASSO_CORNERS + 1))).toContain("selection.rule.corners");
        expect(refusalOf(lasso(2))).toContain("selection.rule.corners");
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
