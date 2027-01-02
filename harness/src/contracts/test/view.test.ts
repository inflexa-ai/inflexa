import { describe, expect, it } from "bun:test";

import { parseJsonAs } from "../../lib/parse-json.js";
import { ChartBlockSchema } from "../report-blocks.js";
import { lassoTest, MAX_FILTER_ITEMS, MAX_LASSO_CORNERS, VIEW_MEMBERS, ViewChartSchema, ViewSchema, type View, type ViewInput } from "../view.js";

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
        for (const type of ["scatter", "embedding", "volcano"]) {
            expect(refusalOf(table({ chart: { type, x: "a", y: "b", group: "c", color: "d" } }))).toContain("one column");
            expect(refusalOf(table({ chart: { type, x: "a", y: "b", group: "c" } }))).toBe("accepted");
            expect(refusalOf(table({ chart: { type, x: "a", y: "b", color: "d" } }))).toBe("accepted");
        }
        expect(refusalOf(table({ chart: { type: "bar", x: "a", y: "b", low: "c" } }))).toContain("Give `low` and `high` together.");
    });

    it("scenario: A bin that a person selects", () => {
        const rule = { kind: "range", column: "depth", from: 2, to: 5 } as const;

        const view = ViewSchema.parse(table({ filters: [rule], selection: { rule, count: 12 } }));

        expect(view).toMatchObject({ filters: [rule], selection: { rule, count: 12 } });
    });

    const twoRows = [
        { row: 0, name: "ISG15" },
        { row: 4, name: "IFIT1" },
    ];
    const rowsOf = (count: number): object[] => Array.from({ length: count }, (_, row) => ({ row, name: `G${String(row)}` }));

    it.each(["table", "cells"])("scenario: Rows that a person selects one after the other, in a view of the kind %s", (kind) => {
        const selected = (rows: object[]): object => ({ kind, source, selection: { rule: { kind: "rows", rows } } });

        expect(ViewSchema.parse(selected(twoRows))).toMatchObject({ selection: { rule: { kind: "rows", rows: twoRows }, count: null, names: [] } });
        expect(refusalOf(selected(rowsOf(MAX_FILTER_ITEMS)))).toBe("accepted");
        expect(refusalOf(selected(rowsOf(MAX_FILTER_ITEMS + 1)))).toStartWith("selection.rule.rows: Too big");
        expect(refusalOf(selected([]))).toStartWith("selection.rule.rows: Too small");
    });

    it("scenario: One segment of a bar", () => {
        const range = { kind: "range", column: "depth", from: 2, to: 5 };
        const selected = (rule: object): object => table({ selection: { rule } });

        for (const rule of [{ kind: "values", column: "day", values: ["3"] }, range]) {
            for (const value of ["treated", null]) {
                const part = { ...rule, group: { column: "arm", value } };
                expect(ViewSchema.parse(selected(part))).toMatchObject({ selection: { rule: part } });
            }
            expect(refusalOf(selected({ ...rule, group: { column: "arm" } }))).toStartWith("selection.rule.group.value: ");
            expect(refusalOf(selected({ ...rule, group: null }))).toStartWith("selection.rule.group: ");
            const parsed = ViewSchema.parse(selected(rule));
            if (parsed.kind !== "table") throw new Error("the test needs a table");
            expect(Object.keys(parsed.selection?.rule ?? {}).sort()).toEqual(Object.keys(rule).sort());
        }
    });

    it.each(["table", "cells"])("a filter of a range and of a set names one group, in a view of the kind %s", (kind) => {
        const group = { column: "arm", value: null };
        const filters = [
            { kind: "range", column: "depth", from: 2, to: 5, group, exclude: true },
            { kind: "set", column: "day", values: ["3"], group: { column: "arm", value: "treated" }, exclude: true },
        ];

        expect(ViewSchema.parse({ kind, source, filters })).toMatchObject({ filters });
        for (const filter of filters) expect(refusalOf({ kind, source, filters: [{ ...filter, group: null }] })).toStartWith("filters.0.group: ");
        const earlier = ViewSchema.parse({ kind, source, filters: [{ kind: "range", column: "depth", from: 2, to: 5 }] });
        expect("filters" in earlier && earlier.filters).toEqual([{ kind: "range", column: "depth", from: 2, to: 5, exclude: false }]);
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

    it("scenario: A zoom into a slice", () => {
        const volume = (members: object): object => ({ kind: "volume", source, ...members });
        const members = { plane: "coronal", camera: { center: [-12.5, 40], zoom: 3.2 }, slice: 12 };

        expect(ViewSchema.parse(volume(members))).toMatchObject(members);
        expect(refusalOf(volume({ slice: 0 }))).toBe("accepted");
        expect(refusalOf(volume({ slice: -1 }))).toStartWith("slice: Too small");
        expect(refusalOf(volume({ slice: 1.5 }))).toStartWith("slice: Invalid input");
        expect(refusalOf(volume({ camera: { center: [0, 0], zoom: 0 } }))).toStartWith("camera.zoom: Too small");
    });

    it("scenario: A free shape", () => {
        const image = (region: object | null): object => ({ kind: "image", source, region });
        const corners = [
            [0, 0],
            [4, 0],
            [6, 3],
            [4, 6],
            [0, 6],
        ];
        expect(ViewSchema.parse(image({ corners }))).toMatchObject({ region: { corners, saved: null } });
        expect(ViewSchema.parse(image({ x: [0, 4], y: [0, 6] }))).toMatchObject({ region: { x: [0, 4], y: [0, 6], saved: null } });
        expect(refusalOf(image({ corners: corners.slice(0, 2) }))).toStartWith("region");
        expect(ViewSchema.parse({ kind: "image", source })).toMatchObject({ region: null });
    });

    describe("many outlines and whole groups", () => {
        const corners = [
            [0, 0],
            [4, 0],
            [4, 6],
        ];
        const moreOutlines = [corners, corners];
        const cells = (selection: object | null, filters: object[] = []): object => ({ kind: "cells", source, filters, selection });

        it("scenario: Two outlines that nobody saved", () => {
            const rule = { kind: "lasso", corners, moreOutlines };
            expect(ViewSchema.parse(cells({ rule }))).toMatchObject({ selection: { rule: { ...rule, saved: null } } });
            expect(ViewSchema.parse(cells(null, [{ map: "UMAP", region: rule }]))).toMatchObject({ filters: [{ region: rule }] });
            expect(ViewSchema.parse({ kind: "image", source, region: { corners, moreOutlines } })).toMatchObject({ region: { corners, moreOutlines } });
            expect(refusalOf(cells({ rule: { ...rule, moreOutlines: [] } }))).toStartWith("selection.rule.moreOutlines");
            expect(refusalOf(cells({ rule: { ...rule, moreOutlines: Array.from({ length: 100 }, () => corners) } }))).toStartWith(
                "selection.rule.moreOutlines",
            );
        });

        it("takes the first outline by the rule of the other ones: a shape closes itself", () => {
            const closed = [...corners, corners[0]];
            expect(refusalOf(cells({ rule: { kind: "lasso", corners: closed } }))).toStartWith("selection.rule.corners");
            expect(refusalOf({ kind: "image", source, region: { corners: closed } })).toStartWith("region");
        });

        it("scenario: A selected region of two clusters", () => {
            const rule = { kind: "groups", column: "leiden", values: ["3", "7"], saved: { id: "r1", name: "Mine" } };
            expect(ViewSchema.parse(cells({ rule }))).toMatchObject({ selection: { rule } });
            expect(refusalOf(cells({ rule: { ...rule, values: [] } }))).toStartWith("selection.rule.values");
            expect(refusalOf(cells({ rule: { ...rule, values: Array.from({ length: 101 }, String) } }))).toStartWith("selection.rule.values");
        });

        it("scenario: A view for an app of an earlier version", () => {
            const written = (view: object): string => JSON.stringify(ViewSchema.parse(view));
            for (const view of [{ kind: "image", source, region: { corners } }, cells({ rule: { kind: "lasso", corners } })])
                expect(written(view)).not.toContain("moreOutlines");
        });
    });

    it("scenario: A shape on some slices", () => {
        const volume = (region: object): object => ({ kind: "volume", source, plane: "sagittal", region });
        const corners = [
            [1, 2, 3],
            [1, 8, 3.5],
            [1, 8, 9],
        ];
        expect(ViewSchema.parse(volume({ corners, through: [12, 8, 9] }))).toMatchObject({ region: { corners, through: [12, 8, 9], saved: null } });
        expect(ViewSchema.parse(volume({ corners }))).toMatchObject({ region: { through: null } });
        expect(refusalOf(volume({ corners: [...corners, [1, 2]] }))).toStartWith("region.corners.3");
        expect(ViewSchema.parse({ kind: "volume", source })).toMatchObject({ region: null });
    });

    it("scenario: The regions of a table, for an app of an earlier version", () => {
        const written = (view: object): string => JSON.stringify(ViewSchema.parse({ kind: "table", source, ...view }));

        expect(written({ hideRegions: true })).toContain('"hideRegions":true');
        expect(written({})).not.toContain("hideRegions");
    });

    it("scenario: An unsaved shape", () => {
        const box = { kind: "box", x: [0, 1], y: [0, 1] };
        const cells = (rule: object): object => ({ kind: "cells", source, selection: { rule } });
        expect(ViewSchema.parse(cells(box))).toMatchObject({ selection: { rule: { ...box, saved: null } } });
        const saved = { id: "r1", name: "T cells" };
        expect(ViewSchema.parse(cells({ ...box, saved }))).toMatchObject({ selection: { rule: { saved } } });
    });

    it("scenario: Two cells of a notebook", () => {
        const file = (place: object): object => ({ kind: "file", source, place: { kind: "cells", ...place } });
        expect(ViewSchema.parse(file({ from: 3, to: 4 }))).toMatchObject({ place: { kind: "cells", from: 3, to: 4 } });
        expect(refusalOf(file({ from: 4, to: 3 }))).toStartWith("place.from");
        expect(refusalOf(file({ from: 0, to: 3 }))).toStartWith("place.from");
    });

    it("scenario: An earlier view of a volume", () => {
        expect(ViewSchema.parse({ kind: "volume", source, place: [1, 2, 3] })).toMatchObject({ place: [1, 2, 3], camera: null, slice: null });
    });

    it("scenario: A notebook with no code", () => {
        expect(ViewSchema.parse({ kind: "file", source, hideCode: true })).toMatchObject({ hideCode: true });
        expect(ViewSchema.parse({ kind: "file", source })).toEqual({ kind: "file", source: { ...source, version: null }, place: null, hideCode: false });
        expect(refusalOf({ kind: "file", source, textSize: null })).toContain("textSize");
    });

    it.each(["table", "cells"])("scenario: A zoom into a chart, of %s", (kind) => {
        const zoomed = (camera: object): object => ({ kind, source, camera });
        const camera = { x: [-2, 2], y: [0, 12] };

        expect(ViewSchema.parse(zoomed(camera))).toMatchObject({ camera });
        expect(ViewSchema.parse({ kind, source })).toMatchObject({ camera: null });
        expect(refusalOf(zoomed({ ...camera, y: [12, 0] }))).toStartWith("camera.y");
        expect(refusalOf(zoomed({ ...camera, x: [1, 1] }))).toStartWith("camera.x");
    });

    it.each(["image", "volume", "cells"])("scenario: Hidden regions, of %s", (kind) => {
        expect(ViewSchema.parse({ kind, source, hideRegions: true })).toMatchObject({ hideRegions: true });
        expect(ViewSchema.parse({ kind, source })).toMatchObject({ hideRegions: false });
    });

    it("scenario: A new member of a view", () => {
        const kinds = Object.entries(VIEW_MEMBERS).map(([kind, members]) => [kind, Object.keys(members).sort()] as const);
        const inContract = ViewSchema.options.map(({ shape }) => {
            const { kind, source: _source, ...members }: Record<string, unknown> & { kind: { value: string } } = shape;
            return [kind.value, Object.keys(members).sort()] as const;
        });

        expect(new Map(inContract.filter(([kind]) => kinds.some(([known]) => known === kind)))).toEqual(new Map(kinds));
    });

    it("scenario: The second sheet of a workbook", () => {
        const workbook = { kind: "table", source: { path: "/project/s1/results.xlsx" } };

        expect(ViewSchema.parse({ ...workbook, sheet: "Treated" })).toMatchObject({ sheet: "Treated" });
        expect(ViewSchema.parse(workbook)).toMatchObject({ sheet: null });
        expect(refusalOf({ ...workbook, sheet: "" })).toContain("sheet");
    });

    it("scenario: Two hidden tracks", () => {
        const genome = (hiddenTracks: string[]): object => ({ kind: "genome", source, hiddenTracks });

        expect(ViewSchema.parse(genome(["reads", "variants"]))).toMatchObject({ hiddenTracks: ["reads", "variants"] });
        expect(refusalOf(genome(["genes", "coverage", "reads", "variants"]))).toBe("accepted");
        expect(refusalOf(genome(["genes", "coverage", "reads", "variants", "reads"]))).toStartWith("hiddenTracks: Too big");
        expect(refusalOf(genome(["peaks"]))).toStartWith("hiddenTracks.0: Invalid option");
        expect(ViewSchema.parse({ kind: "genome", source })).toMatchObject({ hiddenTracks: [] });
    });

    it("scenario: Two genes in the table", () => {
        const cells = (genes: string[]): object => ({ kind: "cells", source, genes });

        expect(ViewSchema.parse(cells(["ISG15", "CXCL10"]))).toMatchObject({ genes: ["ISG15", "CXCL10"] });
        expect(ViewSchema.parse({ kind: "cells", source })).toMatchObject({ genes: [] });
        const many = (count: number): string[] => Array.from({ length: count }, (_, index) => `G${String(index)}`);
        expect(refusalOf(cells(many(50)))).toBe("accepted");
        expect(refusalOf(cells(many(51)))).toStartWith("genes: Too big");
    });

    it("scenario: No cut-off of the effect, in the contract", () => {
        const withEffect = (effect: number): object => table({ chart: { type: "volcano", x: "a", y: "p", thresholds: { significance: 0.05, effect } } });

        expect(refusalOf(withEffect(0))).toBe("accepted");
        expect(refusalOf(withEffect(-1))).toStartWith("chart.thresholds.effect: Too small");
    });

    it("scenario: Cells with a name on the map", () => {
        const points = (count: number): object[] => Array.from({ length: count }, (_, row) => ({ row, name: `AAAC-${String(row)}` }));
        const cells = (labels: object): object => ({ kind: "cells", source, labels });

        expect(ViewSchema.parse(cells({ points: points(50) }))).toMatchObject({ labels: { points: points(50) } });
        expect(ViewSchema.parse({ kind: "cells", source })).toMatchObject({ labels: { points: [] } });
        expect(refusalOf(cells({ points: points(51) }))).toStartWith("labels.points: Too big");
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
        const filter = { kind: "rows", rows: twoRows, exclude: true };

        for (const kind of ["table", "cells"]) expect(ViewSchema.parse({ kind, source, filters: [filter] })).toMatchObject({ filters: [filter] });
        expect(ViewSchema.parse({ kind: "cells", source, filters: [{ kind: "rows", rows: twoRows }] })).toMatchObject({ filters: [{ exclude: false }] });
        expect(refusalOf({ kind: "cells", source, filters: [{ kind: "rows", rows: rowsOf(MAX_FILTER_ITEMS + 1) }] })).toContain("Too big");
    });

    it("refuses a region of two columns as a filter of cells", () => {
        const refused = (filter: object): string => refusalOf({ kind: "cells", source, filters: [filter] });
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

    it("supports optional matrix layer, scale transform, and outlier clipping on cells views without emitting defaults", () => {
        const plain = JSON.stringify(ViewSchema.parse({ kind: "cells", source }));
        expect(plain).not.toContain("layer");
        expect(plain).not.toContain("scaleTransform");
        expect(plain).not.toContain("clipOutliers");

        const full = ViewSchema.parse({ kind: "cells", source, layer: "layers/counts", scaleTransform: "log1p", clipOutliers: true });
        expect(full).toMatchObject({ layer: "layers/counts", scaleTransform: "log1p", clipOutliers: true });
        expect(refusalOf({ kind: "cells", source, scaleTransform: "sqrt" })).toContain("scaleTransform");
        expect(refusalOf({ kind: "cells", source, layer: "" })).toContain("layer");
    });

    it("supports optional coordinateSystem and spatial overlay state on image views without emitting defaults", () => {
        const plain = JSON.stringify(ViewSchema.parse({ kind: "image", source }));
        expect(plain).not.toContain("coordinateSystem");
        expect(plain).not.toContain("overlay");

        const overlay = {
            shown: true,
            table: "square_008um",
            color: { by: "genes", genes: ["MS4A1"], average: false },
            opacity: 0.75,
            pointSize: 3,
            style: "outline",
            shapes: ["spots"],
            labels: ["cell_masks"],
            points: ["transcripts"],
        };
        const full = ViewSchema.parse({ kind: "image", source, coordinateSystem: "global", overlay });
        expect(full).toMatchObject({ coordinateSystem: "global", overlay });
        expect(refusalOf({ kind: "image", source, overlay: { shown: true, opacity: 2 } })).toContain("overlay.opacity");
        expect(refusalOf({ kind: "image", source, overlay: { shown: true, style: "glow" } })).toContain("overlay.style");
    });

    it("supports up to 30 genes when scoring (average: true) while keeping multi-channel per-gene coloring at 3", () => {
        const fourGenes = ["Fezf2", "Satb2", "Snap25", "Mbp"];
        const thirtyGenes = Array.from({ length: 30 }, (_, at) => `G${String(at + 1)}`);
        const thirtyOneGenes = [...thirtyGenes, "G31"];

        expect(ViewSchema.parse({ kind: "cells", source, color: { by: "genes", genes: fourGenes.slice(0, 3), average: false } })).toMatchObject({
            color: { by: "genes", genes: fourGenes.slice(0, 3), average: false },
        });
        expect(ViewSchema.parse({ kind: "cells", source, color: { by: "genes", genes: fourGenes, average: true } })).toMatchObject({
            color: { by: "genes", genes: fourGenes, average: true },
        });
        expect(ViewSchema.parse({ kind: "cells", source, color: { by: "genes", genes: thirtyGenes, average: true } })).toMatchObject({
            color: { by: "genes", genes: thirtyGenes, average: true },
        });
        expect(refusalOf({ kind: "cells", source, color: { by: "genes", genes: fourGenes, average: false } })).toContain("color.genes");
        expect(refusalOf({ kind: "cells", source, color: { by: "genes", genes: thirtyOneGenes, average: true } })).toContain("color.genes");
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

describe("the types of a chart", () => {
    const source = { path: "a.csv", version: null };
    const parse = (chart: Record<string, unknown>) => ViewSchema.safeParse({ kind: "table", source, chart });

    it("scenario: One list for a report and a view", () => {
        const ofReport = ChartBlockSchema.shape.chartType.unwrap().options;
        expect(new Set(ViewChartSchema.options.map((option) => option.shape.type.value))).toEqual(new Set(ofReport));
    });

    it("scenario: A type of a report in a view", () => {
        const domains = { dataPath: "domains.csv", start: "from", end: "to", label: "name" };
        for (const chart of [
            { type: "pie", group: "g", value: "n", donut: true },
            { type: "radar", x: "a", y: "n", group: "g" },
            { type: "stacked-bar", x: "a", y: "n", group: "g" },
            { type: "normalized-bar", x: "a", y: "n", group: "g" },
            { type: "oncoprint", x: "sample", y: "gene", value: "class", tracks: ["subtype"] },
            { type: "lollipop", x: "position", y: "n", track: { ...domains, length: "length" } },
            { type: "locuszoom", x: "position", y: "p", color: "r2", track: domains },
        ]) {
            expect(parse(chart).data).toMatchObject({ chart });
        }
    });

    it("scenario: A part with no group", () => {
        for (const type of ["radar", "stacked-bar", "normalized-bar"]) {
            expect(parse({ type, x: "a", y: "n" }).error?.issues[0]?.path).toEqual(["chart", "group"]);
        }
    });
});
