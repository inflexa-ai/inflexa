import { describe, expect, it } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";

import { TOOL_OUTPUT_KEEP_MAX } from "../../../loop/tool-output.js";
import { resolveReportAssetFromInstallation } from "../../../report-render/asset-lookup.js";
import { GUIDE_CARRIER_ID } from "../../../report-render/chart.js";
import { POINT_NAMES } from "../../../report-render/figures/dense.js";
import { createDrawView } from "../../../report-render/picture.js";
import { readToolCallRecord, withToolCallRecord } from "../../define-tool.js";
import { drawView } from "../draw-view.js";
import { optionArray, seriesOf } from "../../../report-render/test/options.js";
import { contrastRows } from "../__fixtures__/figures.js";
import { tableView, csvOf, viewOf, heatmapRows, HEATMAP, LESS, manyRows, drawingFolder } from "./drawings.js";

const { root, tools, refusalOf, drawnCard } = drawingFolder();

const GROUND = '<rect width="100%" height="100%" fill="#ffffff"/>';

describe("a view has a bounded draw", () => {
    it("draws a counted pie with more rows than the slice limit", async () => {
        const path = "counted-pie.csv";
        const count = 5_001;
        await writeFile(join(root, path), csvOf(Array.from({ length: count }, () => ({ category: "A" }))));

        const { facts } = await drawnCard(viewOf(path, { type: "pie", group: "category" }));
        expect(facts.counted).toEqual({ used: count, leftOut: 0 });
    });

    it("reports a picture limit when a counted pie has too many slices", async () => {
        const path = "counted-slices.csv";
        await writeFile(join(root, path), csvOf(Array.from({ length: 5_001 }, (_, index) => ({ category: `C${index}` }))));

        const result = await drawView(tableView(viewOf(path, { type: "pie", group: "category" })), undefined, {
            ...tools().files,
            draw: createDrawView(resolveReportAssetFromInstallation),
            signal: undefined,
            onRead: () => undefined,
        });
        expect(result._unsafeUnwrapErr()).toEqual({
            kind: "no_picture",
            reason: `the pie has 5,001 slices, and a picture shows at most 5,000; ${LESS}`,
        });
    });

    it.each([
        ["a swimmer plot", { type: "swimmer", y: "pair", low: "from", high: "to" }, 400, "the picture prints only some of the 200 names"],
        ["a forest plot", { type: "forest", y: "name", x: "value", low: "low", high: "high" }, 200, "the picture prints only some of the 200 names"],
        ["a radar chart", { type: "radar", x: "pair", y: "value", group: "arm" }, 400, "the picture prints only some of the 200 names"],
        ["a swimmer plot with names that a person can read", { type: "swimmer", y: "pair", low: "from", high: "to" }, 40, undefined],
    ])("scenario: The facts say that names are not in the picture: %s", async (_name, chart, rows, cut) => {
        await writeFile(join(root, "names.csv"), manyRows(rows));
        const result = await tools().draw(viewOf("names.csv", chart));

        expect(result).toMatchObject({ shown: true });
        expect("views" in result && result.views?.[0]?.facts?.cut).toBe(cut);
    });

    it("the corners that have no value count, because each one has a place in the drawing", async () => {
        // 200 polygons over 400 axes, with one value on each axis.
        const rows = Array.from({ length: 400 }, (_, i) => ({ axis: `A${String(i)}`, polygon: `P${String(i % 200)}`, value: 1 }));
        await writeFile(join(root, "sparse.csv"), csvOf(rows));

        expect(await refusalOf(viewOf("sparse.csv", { type: "radar", x: "axis", y: "value", group: "polygon" }))).toBe(
            `the radar chart has 80,000 corners, and a picture shows at most 5,000; ${LESS}`,
        );
    });

    it("the error bar of a mean counts no bar", async () => {
        const rows = Array.from({ length: 20_000 }, (_, i) => ({ name: `N${String(i % 10_000)}`, value: 1 + (i % 7) + Math.floor(i / 10_000) }));
        await writeFile(join(root, "many-means.csv"), csvOf(rows));

        expect((await tools().draw(viewOf("many-means.csv", { type: "bar", x: "name", y: "value" }, { look: { samples: false } }))).shown).toBe(true);
    });

    it.each(["stacked-bar", "scatter", "line"])("scenario: A chart with too many groups: a %s", async (type) => {
        const rows = Array.from({ length: 1_001 }, (_, i) => ({ x: 1, y: 1 + (i % 9), group: `G${String(i)}` }));
        await writeFile(join(root, "groups.csv"), csvOf(rows));

        expect(await refusalOf(viewOf("groups.csv", { type, x: "x", y: "y", group: "group" }))).toBe(
            `the chart has 1,001 groups, and a picture shows at most 1,000; ${LESS}`,
        );
    });

    it("groups that draw nothing count too", async () => {
        const rows = Array.from({ length: 1_001 }, (_, i) => ({ x: "a", y: 0, group: `G${String(i)}` }));
        await writeFile(join(root, "empty-groups.csv"), csvOf(rows));

        expect(await refusalOf(viewOf("empty-groups.csv", { type: "normalized-bar", x: "x", y: "y", group: "group" }))).toBe(
            `the chart has 1,001 groups, and a picture shows at most 1,000; ${LESS}`,
        );
    });

    it("scenario: A heatmap with a side that no image has", async () => {
        await writeFile(join(root, "long.csv"), csvOf(heatmapRows(16_001, 1)));

        expect(await refusalOf(viewOf("long.csv", HEATMAP))).toBe(`the heatmap has 16,001 rows or columns, and a picture shows at most 16,000; ${LESS}`);
    });

    it("a bar that is the mean of its rows counts one time", async () => {
        await writeFile(join(root, "means.csv"), manyRows(60_000));

        expect((await drawnCard(viewOf("means.csv", { type: "bar", x: "arm", y: "value" }))).facts.rows.shown).toBe(60_000);
    });

    it("scenario: A heatmap of 1,000 genes and 100 samples", async () => {
        const rows = heatmapRows(1_000, 100).map((row, i) => ({ ...row, z: i === 100 ? "" : (row.z ?? ""), arm: i % 100 < 50 ? "control" : "treated" }));
        await writeFile(join(root, "expression.csv"), csvOf(rows));

        const { facts, markup, figure } = await drawnCard(viewOf("expression.csv", { ...HEATMAP, tracks: ["arm"] }));

        expect(facts.rows).toEqual({ file: 100_000, shown: 100_000 });
        expect(figure).toBeUndefined();
        // The names and the scale stay text, and only the cells are a picture.
        for (const text of ["GENE0", "control", "treated"]) expect(markup).toContain(`>${text}</text>`);
        expect(markup.split('href="data:image/png;base64,')).toHaveLength(2);
        expect(Buffer.byteLength(markup)).toBeLessThan(700_000);
    });

    it("scenario: A figure of many marks does not stop the host", async () => {
        const rows = Array.from({ length: 12_000 }, (_, i) => `term ${String(i)},${String(1 + (i % 9) / 10)},0.5,2.5`);
        await writeFile(join(root, "many.csv"), ["term,ratio,low,high", ...rows].join("\n"));
        const { draw } = tools();
        let last = performance.now();
        let longestMs = 0;
        // oxlint-disable-next-line eslint-js/no-restricted-syntax -- the beat measures how long the event loop stands still, and the test clears it.
        const beat = setInterval(() => {
            longestMs = Math.max(longestMs, performance.now() - last);
            last = performance.now();
        }, 10);

        try {
            const result = await draw(viewOf("many.csv", { type: "forest", y: "term", x: "ratio", low: "low", high: "high" }));
            const refusal = { shown: false, reason: `the forest plot has 12,000 terms, and a picture shows at most 3,000; ${LESS}` };
            expect(result).toEqual(withToolCallRecord(refusal, readToolCallRecord(result)));
        } finally {
            clearInterval(beat);
        }

        expect(Math.max(longestMs, performance.now() - last)).toBeLessThan(500);
    });

    it("scenario: A volcano plot of 60,000 genes", async () => {
        await writeFile(join(root, "all.csv"), csvOf(contrastRows(60_000)));

        const { facts, markup } = await drawnCard(viewOf("all.csv", { type: "volcano", x: "log2_fold_change", y: "padj", label: "gene" }));

        expect(Buffer.byteLength(markup)).toBeLessThanOrEqual(1_048_576);
        expect(facts.rows).toEqual({ file: 60_000, shown: 60_000 });
        expect(facts.groups.reduce((sum, { rows }) => sum + rows, 0)).toBe(60_000);
        expect(facts.names).toHaveLength(8);
    });

    it("scenario: A volcano plot of a whole transcriptome", async () => {
        await writeFile(join(root, "genes-15k.csv"), csvOf(contrastRows(15_000)));

        const { facts, ...card } = await drawnCard(viewOf("genes-15k.csv", { type: "volcano", x: "log2_fold_change", y: "padj", label: "gene" }));

        expect(card.markup).not.toContain("<image");
        expect(card.figure?.type).toBe("volcano");
        const series = seriesOf(card.figure?.option ?? {});
        expect(series.filter(({ id }) => id !== GUIDE_CARRIER_ID).map(({ name }) => name)).toEqual([
            "Down (6,167)",
            "Up (6,166)",
            "Below a threshold (2,667)",
            "Point names",
        ]);
        expect(optionArray(series.find(({ id }) => id === POINT_NAMES) ?? {}, "data")).toHaveLength(8);
        expect(facts.groups.map(({ rows }) => rows)).toEqual([6_167, 6_166, 2_667]);
        expect(JSON.stringify(card).length).toBeLessThanOrEqual(TOOL_OUTPUT_KEEP_MAX);
    });

    it("a picture that fits in no form gives a reason", async () => {
        await writeFile(join(root, "small.csv"), csvOf(heatmapRows(4, 4)));
        const draw = createDrawView(resolveReportAssetFromInstallation);

        const drawn = await drawView(tableView(viewOf("small.csv", HEATMAP)), undefined, {
            ...tools().files,
            draw: (view, readFiles, signal) => draw({ ...view, limits: { ...view.limits, markupBytes: 1_000 } }, readFiles, signal),
            signal: undefined,
            onRead: () => undefined,
        });

        expect(drawn._unsafeUnwrapErr()).toEqual({ kind: "no_picture", reason: `the picture of the chart is too large for the chat; ${LESS}` });
    });

    it.each([
        ["scenario: A heatmap of 100 genes and 100 samples", 100, true],
        ["scenario: A heatmap of 200 genes and 100 samples", 200, true],
    ])("%s", async (_name, genes, interactive) => {
        await writeFile(join(root, `large-${String(genes)}.csv`), csvOf(heatmapRows(genes, 100)));

        const { facts: _facts, ...card } = await drawnCard(viewOf(`large-${String(genes)}.csv`, HEATMAP));

        expect(card.markup.slice(card.markup.indexOf(">") + 1)).toStartWith(GROUND);
        expect(card.markup.split('href="data:image/png;base64,')).toHaveLength(2);
        expect(card.markup.split("href=")).toHaveLength(2);
        expect(Buffer.byteLength(card.markup)).toBeLessThanOrEqual(1_048_576);
        expect(JSON.stringify(card).length).toBeLessThanOrEqual(TOOL_OUTPUT_KEEP_MAX);
        expect(card.figure !== undefined).toBe(interactive);
    });
});
