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

    it("keeps a lasso in its bound", () => {
        const lasso = (corners: number): object =>
            table({ selection: { rule: { kind: "lasso", x: "a", y: "b", corners: Array.from({ length: corners }, (_, at) => [at, at * at]) } } });

        expect(refusalOf(lasso(MAX_LASSO_CORNERS))).toBe("accepted");
        expect(refusalOf(lasso(MAX_LASSO_CORNERS + 1))).toContain("selection.rule.corners");
        expect(refusalOf(lasso(2))).toContain("selection.rule.corners");
    });

    it("takes no limits of an axis in the wrong order", () => {
        expect(refusalOf(table({ axes: { x: { min: 2, max: 1 } } }))).toContain("`min` is less than `max`.");
        expect(refusalOf(table({ axes: { x: { min: 2 } } }))).toBe("accepted");
    });
});
