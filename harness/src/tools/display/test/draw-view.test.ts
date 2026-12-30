import { describe, expect, it } from "bun:test";
import { copyFile, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { ok } from "neverthrow";

import type { PresentationPart } from "../../../contracts/chat-parts.js";
import { ChartBlockSchema } from "../../../contracts/report-blocks.js";
import { PresentationPartSchema } from "../../../contracts/schemas/chat-parts.js";
import { parseJsonAs } from "../../../lib/parse-json.js";
import { deriveChartOption } from "../../../report-render/chart.js";
import { type DrawView } from "../../../report-render/picture.js";
import { drawView } from "../draw-view.js";
import { FIGURE_CASES } from "../__fixtures__/figures.js";
import { tableView, csvOf, viewOf, heatmapRows, HEATMAP, drawingFolder } from "./drawings.js";

const { root, tools, refusalOf, drawnCard, writeCase } = drawingFolder();

const GROUND = '<rect width="100%" height="100%" fill="#ffffff"/>';

/**
 * A part without what the process and the platform decide: the last digits of a computed number, and the place of each
 * text. A test that uses the chart runtime before the harness loads it leaves the runtime with another height of a text.
 */
function comparable({ title, content }: PresentationPart): unknown {
    if (content.kind !== "svg") throw new Error(`the part has the kind ${content.kind}`);
    const texts = content.markup
        .split("</text>")
        .slice(0, -1)
        .map((before) => before.slice(before.lastIndexOf(">") + 1));
    const figure = JSON.stringify(content.figure, (_key, value: unknown) => (typeof value === "number" ? Number(value.toPrecision(9)) : value));
    return { title, ground: content.markup.includes(GROUND), texts, figure };
}

describe("the chart of a view", () => {
    it.each(FIGURE_CASES.map((one) => [one.view.chart.type, one] as const))("draws a %s, and its card has the picture and the option", async (type, one) => {
        await writeCase(one);

        const { title, markup, figure } = await drawnCard(one.view, "A figure");

        expect(title).toBe("A figure");
        expect(markup).toStartWith("<svg");
        expect(markup.slice(markup.indexOf(">") + 1)).toStartWith(GROUND);
        expect(markup).not.toContain("<image");
        expect(figure?.type).toBe(type);
        expect(figure?.heightPx).toBeGreaterThan(0);
        expect(figure?.option.title).toBeUndefined();
    });

    // The web clients do their tests with these files. `WRITE_FIGURE_PARTS=1 bun test <this file>` writes them again.
    it.each(FIGURE_CASES.map((one) => [one.view.chart.type, one] as const))("the fixture of the %s part is what the tools give", async (type, one) => {
        await writeCase(one);
        const { title, facts: _facts, ...content } = await drawnCard(one.view, `A ${type} figure`);
        const part = PresentationPartSchema.parse({ type: "data-presentation", id: `figure-${type}`, title, content: { kind: "svg", ...content } });
        const file = new URL(`../__fixtures__/figure-parts/${type}.json`, import.meta.url);
        if (process.env.WRITE_FIGURE_PARTS === "1") await writeFile(file, `${JSON.stringify(part, null, 4)}\n`);

        expect(comparable(parseJsonAs(await readFile(file, "utf8"), PresentationPartSchema))).toEqual(comparable(part));
    });

    it.each([
        { type: "scatter", x: "a", y: "b", color: "b", label: "name" },
        { type: "embedding", x: "a", y: "b", group: "arm" },
        { type: "bar", x: "name", y: "b" },
        { type: "line", x: "a", y: "b", group: "arm" },
        { type: "histogram", x: "b" },
        { type: "box", x: "arm", y: "b" },
    ])("draws the basic type $type", async (chart) => {
        const rows = Array.from({ length: 24 }, (_, i) => ({ name: `s${String(i)}`, a: i, b: ((i * 7) % 11) + 0.5, arm: i % 2 === 0 ? "A" : "B" }));
        await writeFile(join(root, "basic.csv"), csvOf(rows));

        const { figure, facts } = await drawnCard(viewOf("basic.csv", chart));

        expect(figure?.type).toBe(chart.type);
        expect(facts.rows).toEqual({ file: 24, shown: 24 });
    });

    it("gives the option that a report draws from the same rows and columns", async () => {
        const rows = heatmapRows(6, 4);
        await writeFile(join(root, "same.csv"), csvOf(rows));
        const block = ChartBlockSchema.parse({
            kind: "chart",
            id: "in-a-report",
            binding: { kind: "artifact-table", path: "same.csv", hash: "sha256:ab", columnLabels: { z: "Row z-score" } },
            chartType: "heatmap",
            encoding: { x: "sample", y: "gene", value: "z" },
        });

        const { figure } = await drawnCard(viewOf("same.csv", HEATMAP, { columnNames: [{ column: "z", name: "Row z-score" }] }));

        const ofReport = deriveChartOption(block, rows, ["sample", "gene", "z"])._unsafeUnwrap();
        expect(JSON.stringify(figure?.option)).toBe(JSON.stringify(ofReport));
    });

    it("scenario: A survival curve with its risk table", async () => {
        const km = FIGURE_CASES.find(({ view }) => view.chart.type === "km");
        if (km === undefined) throw new Error("no case has the type km");
        await writeCase(km);

        const { markup } = await drawnCard(km.view);

        for (const text of ["treated", "control", "97", "88"]) expect(markup).toContain(`>${text}</text>`);
    });

    it("scenario: A survival curve from one row for each patient", async () => {
        const patients = Array.from({ length: 24 }, (_, i) => ({
            PATIENT: `P${String(i)}`,
            OS_MONTHS: i + 1,
            OS_STATUS: i % 3 === 0 ? "0:LIVING" : "1:DECEASED",
            ARM: i % 2,
        }));
        await writeFile(join(root, "patients.csv"), csvOf(patients));
        const km = { type: "km", x: "OS_MONTHS", event: "OS_STATUS", eventIs: ["1:DECEASED"], group: "ARM", subject: "PATIENT" };

        const { markup, facts } = await drawnCard(viewOf("patients.csv", km));

        for (const text of ["Number at risk", "Event-free probability", "OS_MONTHS", "12"]) expect(markup).toContain(`>${text}</text>`);
        expect(facts.estimate).toEqual({
            method: "Kaplan-Meier (product limit), with 95% log-log limits (Greenwood)",
            used: 24,
            leftOut: 0,
            unit: "subjects",
            censored: ["0:LIVING"],
        });
        expect(await refusalOf(viewOf("patients.csv", { ...km, eventIs: ["DECEASED"] }))).toBe(
            '`eventIs` names "DECEASED", and the column OS_STATUS holds "0:LIVING", "1:DECEASED"; nothing was drawn',
        );
    });

    it("a cell of the file is text in the picture, never markup", async () => {
        await writeFile(join(root, "hostile.csv"), 'gene,sample,z\n<script>alert(1)</script>,"a"" onload=""x",1\nG2,{a|b},2\n');

        const { markup } = await drawnCard(viewOf("hostile.csv", HEATMAP));

        expect(markup).toContain("&lt;script&gt;");
        expect(markup).not.toContain("<script");
        expect(markup).not.toContain('onload="');
    });
});

const VOLCANO = { type: "volcano", x: "effect", y: "padj", label: "gene" } as const;
const GENE_ROWS = [
    { gene: "UP1", effect: 3, padj: 0.001 },
    { gene: "UP2", effect: 2, padj: 0.01 },
    { gene: "UP3", effect: 4, padj: 0.0001 },
    { gene: "DOWN1", effect: -3, padj: 0.002 },
    { gene: "DOWN2", effect: -2, padj: 0.02 },
    { gene: "FLAT1", effect: 0.1, padj: 0.9 },
    { gene: "FLAT2", effect: 0.2, padj: 0.8 },
    { gene: "FLAT3", effect: 3, padj: 0.7 },
    { gene: "FLAT4", effect: -0.1, padj: 0.001 },
    { gene: "FLAT5", effect: 0, padj: 1 },
    { gene: "MITO", effect: 5, padj: 0.0001 },
];

describe("the formats of a file", () => {
    const tsv = csvOf(GENE_ROWS).replaceAll(",", "\t");

    it.each([
        ["genes.tsv", tsv],
        ["genes.json", JSON.stringify(GENE_ROWS)],
        ["genes.csv.gz", gzipSync(csvOf(GENE_ROWS))],
        ["genes.json.gz", gzipSync(JSON.stringify(GENE_ROWS))],
        ["genes.tsv.gz", gzipSync(tsv)],
        ["genes.parquet", undefined],
    ])("%s draws the same rows as the CSV file", async (path, content) => {
        await writeFile(join(root, path), content ?? (await readFile(new URL("../__fixtures__/genes.parquet", import.meta.url))));
        await writeFile(join(root, "genes.csv"), csvOf(GENE_ROWS));

        expect((await drawnCard(viewOf(path, VOLCANO))).facts).toEqual((await drawnCard(viewOf("genes.csv", VOLCANO))).facts);
    });

    it.each([
        ["damaged.parquet.gz", "PAR1", "damaged.parquet did not parse as parquet: the file is damaged"],
        ["ragged.csv.gz", "gene,effect,padj\nA,1\n", "ragged.csv did not parse as csv: a ragged row"],
        ["nested.json.gz", '[{"gene":{"a":1}}]', "nested.json did not parse as json"],
    ])("the reason for %s names the format of the file inside", async (path, content, reason) => {
        await writeFile(join(root, path), gzipSync(content));

        expect(await refusalOf(viewOf(path, VOLCANO))).toStartWith(reason);
    });

    // A picture starts a process, thus each test draws one.
    it.each([
        ["odd.parquet", "an infinite number", { kind: "number", column: "effect", test: "greaterThan", value: 1_000 }, 1],
        ["odd.json", "an infinite number", { kind: "number", column: "effect", test: "greaterThan", value: 1_000 }, 1],
        ["odd.parquet", "an integer over 2^53 as text", { kind: "set", column: "id", values: ["9007199254740993"] }, 1],
        ["odd.parquet", "an integer of 2^53 in a column of small ones", { kind: "number", column: "small", test: "absGreaterThan", value: 0 }, 3],
    ])("%s keeps %s", async (path, _what, filter, shown) => {
        // The columns: `id` 9007199254740993, 7, 2^53; `effect` Infinity, -Infinity, 1.5; `small` 1, 2^53, -2^53; `v` 1, NaN, null.
        await copyFile(new URL("../__fixtures__/odd.parquet", import.meta.url), join(root, "odd.parquet"));
        await writeFile(join(root, "odd.json"), '[{"v":1,"small":1,"effect":1e400},{"v":2,"small":2,"effect":1.5}]');

        const { facts } = await drawnCard(viewOf(path, { type: "scatter", x: "v", y: "small" }, { filters: [filter] }));
        expect(facts.rows.shown).toBe(shown);
    });
});

describe("the draws of large cohorts at the same time", () => {
    it("hold two answers of the data reader at most, and a stopped call leaves the line", async () => {
        const view = tableView(viewOf("cohort.maf", { type: "oncoprint", x: "s", y: "g", value: "c" }));
        const { files } = tools();
        const drawings: Array<() => void> = [];
        const draw: DrawView = async (_view, readFiles) => {
            const read = (await readFiles())._unsafeUnwrap();
            if (!("alterations" in read)) return ok({ kind: "over_cells", cells: 600_000 });
            await new Promise<void>((resolve) => drawings.push(resolve));
            return ok({ kind: "over_marks", detail: "drawn" });
        };
        await writeFile(join(root, "cohort.maf"), "s\tg\tc\n");
        let asked = 0;
        const alterations = { rows: 1, matching: 1, geneCount: 0, genes: [], samples: [], classes: [], cells: [], counts: [], tracks: [] };
        const ask = () => {
            asked += 1;
            return Promise.resolve(ok({ alterations, files: [] }));
        };
        const stop = new AbortController();
        const start = (signal: AbortSignal) => drawView(view, undefined, { ...files, draw, signal, ask });
        const settled = () => Bun.sleep(20);

        const draws = [start(stop.signal), start(stop.signal)];
        await settled();
        const stopped = start(stop.signal);
        const last = start(new AbortController().signal);
        await settled();
        expect(asked).toBe(2);

        stop.abort();
        expect((await stopped)._unsafeUnwrapErr().kind).toBe("too_large");
        for (const end of drawings.splice(0)) end();
        await Promise.all(draws);
        await settled();
        expect(asked).toBe(3);
        for (const end of drawings) end();
        expect((await last)._unsafeUnwrapErr().reason).toBe("drawn");
    });
});
