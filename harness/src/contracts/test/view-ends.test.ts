import { describe, expect, test } from "bun:test";

import { endedBy } from "../view-ends.js";
import { FileViewSchema, updateWith, viewWith } from "../view.js";

const VOLCANO = { type: "volcano", x: "lfc", y: "padj" };
const source = { path: "/project/s1/de.csv" };
const FREE = { min: null, max: null, log: false };

describe("endedBy", () => {
    test("an app puts the end of the old values under a change of a tab that the message did not carry", () => {
        const tab = FileViewSchema.parse({
            kind: "table",
            source,
            chart: VOLCANO,
            axes: { x: { min: -5 }, y: { max: 9 } },
            camera: { x: [0, 1], y: [2, 3] },
            look: { opacity: 0.4, hiddenGroups: ["Up"] },
        });
        const asked = { chart: { ...VOLCANO, x: "stat", group: "process" } };

        const next = viewWith(tab, updateWith("table", endedBy(tab, asked), asked))._unsafeUnwrap();

        expect(next).toMatchObject({ axes: { x: FREE, y: { max: 9 } }, camera: null, look: { opacity: 0.4, hiddenGroups: [] } });
    });

    test("the same values end nothing", () => {
        const tab = FileViewSchema.parse({ kind: "table", source, chart: VOLCANO, axes: { x: { min: -5 } } });

        expect(endedBy(tab, { chart: VOLCANO, look: { opacity: 1 } })).toEqual({});
    });

    test("a chart ends the rows that the person reads in its place, unless the change names the form", () => {
        const tab = FileViewSchema.parse({ kind: "table", source, chart: VOLCANO, form: "table" });

        expect(endedBy(tab, { chart: VOLCANO })).toEqual({ form: "chart" });
        expect(endedBy(tab, { chart: VOLCANO, form: "table" })).toEqual({});
        expect(endedBy(tab, { chart: null })).not.toHaveProperty("form");
        const both = FileViewSchema.parse({ kind: "table", source, chart: VOLCANO, form: "both" });
        expect(endedBy(both, { chart: VOLCANO })).toEqual({});
    });

    test("another color of the cells ends the range and the hidden groups", () => {
        const tab = FileViewSchema.parse({ kind: "cells", source, color: { by: "column", column: "leiden" }, hiddenGroups: ["3"] });

        expect(endedBy(tab, { color: { by: "column", column: "sample" } })).toEqual({ range: null, hiddenGroups: [] });
    });
});
