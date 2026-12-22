/** The embedded text of a row of the file index, by the type of the row. */

import { describe, expect, it } from "bun:test";

import { fileIndexText, tableColumnsOf } from "../file-index-writes.js";

describe("the embedded text of a row", () => {
    it("is the facts of an output that is a member of a group", () => {
        const text = fileIndexText({
            type: "output",
            entry: "runs/r1/de/output/plot_01.csv",
            dataType: "table",
            format: "csv",
            stepTitle: "Differential expression",
            columns: ["gene", "padj"],
            details: { memberOf: "runs/r1/de/group/plots" },
        });

        expect(text).toBe("runs/r1/de/output/plot_01.csv | table | csv | Differential expression | gene, padj");
    });

    it("is the description only for a pattern row", () => {
        const text = fileIndexText({
            type: "output-group",
            entry: "runs/r1/de/group/plots",
            description: "plots: One volcano table per contrast",
            dataType: "table",
            details: { count: 40 },
        });

        expect(text).toBe("plots: One volcano table per contrast");
    });
});

describe("the column names of a table", () => {
    const columns = (path: string, text: string, more = false) => tableColumnsOf(path, Buffer.from(text), more);

    it("are the names of the header below the comments, and not the comment", () => {
        expect(columns("output/de.csv", "# made by a step\ngene,padj\nTP53,0.01\n")).toEqual(["gene", "padj"]);
    });

    it("are the names of a header that starts with a hash, and not the cells below it", () => {
        expect(columns("output/peaks.tsv", "#chrom\tstart\nchr1\t100\n")).toEqual(["#chrom", "start"]);
    });

    it("leave out the last name of a header that the read cuts", () => {
        expect(columns("output/wide.csv", "s1,s2,s", true)).toEqual(["s1", "s2"]);
        expect(columns("output/wide.csv", "s1,s2,s3\n", true)).toEqual(["s1", "s2", "s3"]);
    });

    it("are absent for a file that is no table", () => {
        expect(columns("output/plot.png", "a,b\n")).toBeUndefined();
        expect(columns("output/de.csv", "a,b\u0000\n")).toBeUndefined();
        expect(columns("output/de.csv", "")).toBeUndefined();
    });
});
