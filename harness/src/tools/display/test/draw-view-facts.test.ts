import { beforeAll, describe, expect, it } from "bun:test";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { gzipSync } from "node:zlib";
import type { ModelMessage } from "ai";
import { ok } from "neverthrow";
import { z } from "zod";

import { referenceRecords } from "../../../app/open-view.js";
import { formatOpenView, sanitizeTurnReferences } from "../../../app/turn-references.js";
import { DRAW_SLICES, drawSliceOf } from "../../../contracts/cell-draw-order.js";
import { viewText, ViewTurnReferenceSchema } from "../../../contracts/turn-references.js";
import { parseJsonAs } from "../../../lib/parse-json.js";
import { TOOL_OUTPUT_KEEP_MAX, TOOL_RESULT_CAP } from "../../../loop/tool-output.js";
import { decodeTable } from "../../../report-model/production-resolver.js";
import { resolveReportAssetFromInstallation } from "../../../report-render/asset-lookup.js";
import { createDrawView, type DrawView } from "../../../report-render/picture.js";
import type { ViewFacts } from "../../../report-render/view-facts.js";
import type { HostTaskAnswer, ViewCardTask } from "../../../workspace/decode-tasks.js";
import { readToolCallRecord, readToolResultImages, withToolCallRecord } from "../../define-tool.js";
import { CalledViewSchema } from "../called-view.js";
import { drawView } from "../draw-view.js";
import { FIGURE_CASES } from "../__fixtures__/figures.js";
import { seriesOf } from "../../../report-render/test/options.js";
import {
    tableView,
    csvOf,
    calledOf,
    viewOf,
    heatmapRows,
    GENE_ROWS,
    HEATMAP,
    VOLCANO,
    paddedCsv,
    MIB,
    LESS,
    drawingFolder,
    type ViewText,
} from "./drawings.js";

const { root, tools, refusalOf, drawnCard, writeCase } = drawingFolder();

/** The worker parses the bytes of a file, thus its answer can have any shape. */
const AnyAnswer = z.custom<HostTaskAnswer<ViewCardTask>>(() => true);

const TREE_ROWS = [
    { parent: "root", child: "GENE0", height: 1 },
    { parent: "root", child: "GENE1", height: 1 },
];
const treeAt = (dataPath: string) => ({ dataPath, parent: "parent", child: "child", height: "height" });

describe("the rows and the facts of a view", () => {
    it("the groups are at most 50, the largest first", async () => {
        const rows = Array.from({ length: 60 }, (_, group) =>
            Array.from({ length: group + 1 }, (_row, i) => ({ a: group, b: i, arm: `arm ${String(group)}` })),
        ).flat();
        await writeFile(join(root, "arms.csv"), csvOf(rows));

        const { facts } = await drawnCard(viewOf("arms.csv", { type: "embedding", x: "a", y: "b", group: "arm" }));

        expect(facts.groups).toEqual(Array.from({ length: 50 }, (_, i) => ({ name: `arm ${String(59 - i)}`, rows: 60 - i })));
    });

    it("the groups of an MA plot count each gene with a place on its axis", async () => {
        const rows = [
            { mean: 10, effect: 2, p: 0.01 },
            { mean: 20, effect: -2, p: 0.02 },
            { mean: 30, effect: 1, p: 0.5 },
            { mean: 40, effect: 0.5, p: "" },
            { mean: 50, effect: 0.1, p: 0.9 },
            { mean: 0, effect: 3, p: 0.01 },
        ];
        await writeFile(join(root, "ma.csv"), csvOf(rows));

        const { facts } = await drawnCard(viewOf("ma.csv", { type: "ma", x: "mean", y: "effect", p: "p" }));

        expect(facts.rows).toEqual({ file: 6, shown: 6 });
        expect(facts.groups).toEqual([
            { name: "Not significant", rows: 3 },
            { name: "p < 0.1", rows: 2 },
        ]);
    });

    it("a long name of a group is cut in the facts", async () => {
        await writeFile(join(root, "long.csv"), `a,b,arm\n1,2,${"g".repeat(1_000)}\n2,3,B\n3,4,B\n`);

        const { facts } = await drawnCard(viewOf("long.csv", { type: "scatter", x: "a", y: "b", group: "arm" }));

        expect(facts.groups).toEqual([
            { name: "B", rows: 2 },
            { name: `${"g".repeat(199)}…`, rows: 1 },
        ]);
    });

    it("a name of the picture that only a removed row holds is no named point", async () => {
        const rows = Array.from({ length: 30 }, (_, i) => ({
            variant: i === 0 ? "2" : `rs${String(i)}`,
            chromosome: 1 + (i % 3),
            position: i * 1_000,
            p: i === 7 ? 1e-12 : 0.5,
        }));
        await writeFile(join(root, "variants.csv"), csvOf(rows));
        const chart = { type: "manhattan", x: "position", y: "p", group: "chromosome", label: "variant" };

        const { facts } = await drawnCard(viewOf("variants.csv", chart, { filters: [{ kind: "set", column: "variant", values: ["2"], exclude: true }] }));

        expect(facts.names).toEqual(["rs7"]);
    });

    it("scenario: The groups of a volcano plot", async () => {
        await writeFile(join(root, "genes.csv"), csvOf(GENE_ROWS));

        const { facts, markup } = await drawnCard(
            viewOf("genes.csv", VOLCANO, { filters: [{ kind: "set", column: "gene", values: ["MITO"], exclude: true }] }),
        );

        expect(facts).toEqual({
            rows: { file: 11, shown: 10 },
            groups: [
                { name: "Below a threshold", rows: 5 },
                { name: "Up", rows: 3 },
                { name: "Down", rows: 2 },
            ],
            names: ["UP3", "UP1", "DOWN1", "UP2", "DOWN2"],
            leftOut: [],
        });
        expect(markup).not.toContain("MITO");
    });

    it("scenario: The view of a message", async () => {
        // The rows of `GENE_ROWS`.
        await copyFile(new URL("../__fixtures__/genes.parquet", import.meta.url), join(root, "genes.parquet"));
        const reference = ViewTurnReferenceSchema.parse({
            kind: "view",
            version: 1,
            active: {
                tab: "tab-1",
                view: viewOf("genes.parquet", VOLCANO, { filters: [{ kind: "number", column: "effect", test: "greaterThan", value: 0 }] }),
            },
            screen: { theme: "dark", width: 900, height: 600 },
        });
        const { active } = parseJsonAs(
            viewText(reference),
            z.object({ active: z.object({ view: z.looseObject({ kind: z.string(), source: z.object({ path: z.string() }) }) }) }),
        );

        const { facts, figure } = await drawnCard(active.view);

        expect(figure?.type).toBe("volcano");
        expect(facts.rows).toEqual({ file: 11, shown: 7 });
    });

    it("scenario: The agent sets a column whose name starts with a byte order mark", async () => {
        await writeFile(join(root, "marked.csv"), `\ufeff${csvOf(GENE_ROWS)}`);
        const chart = { ...VOLCANO, label: "\ufeffgene" };
        const sent = {
            kind: "view",
            version: 1,
            active: { tab: "tab-1", view: viewOf("marked.csv", chart) },
            screen: { theme: "dark", width: 900, height: 600 },
        };
        const [reference] = sanitizeTurnReferences([sent])._unsafeUnwrap() ?? [];
        if (reference?.kind !== "view") throw new Error("the message has no view");
        const line = formatOpenView(reference).split("\n").at(-1) ?? "";
        const read = parseJsonAs(line, z.object({ active: z.object({ view: z.object({ chart: z.object({ label: z.string() }) }) }) }));

        expect(line).toContain('"label":"\\ufeffgene"');
        const filter = { kind: "set", column: read.active.view.chart.label, values: ["UP1"] };
        expect((await drawnCard(viewOf("marked.csv", chart, { filters: [filter] }))).facts.rows).toEqual({ file: 11, shown: 1 });
    });

    describe("a map of a Parquet file from pandas", () => {
        const FIXTURE = new URL("../__fixtures__/cells.parquet", import.meta.url);
        const CATEGORIES = ["Mast", "B cell", "NK", "T cell"];

        /** The groups of the layers of a map, where the group at the place `g` of `inFile` draws at `(g + slice) % G`. */
        async function turnsOf(column: string, inFile: readonly string[], isShown: (group: string) => boolean = () => true): Promise<string[]> {
            const decoded = await decodeTable("parquet", await readFile(FIXTURE), { columns: [column], cellBudget: 1_000, numericText: false });
            if (decoded.kind !== "rows") throw new Error(`the fixture gave ${decoded.kind}`);
            const cells = decoded.rows.map((row, index) => ({ group: String(row[column]), slice: drawSliceOf(index) }));
            return Array.from({ length: DRAW_SLICES }, (_, slice) => {
                const groups = new Set(cells.filter((cell) => cell.slice === slice && isShown(cell.group)).map(({ group }) => group));
                const turn = (group: string): number => (inFile.indexOf(group) + slice) % inFile.length;
                return [...groups].sort((one, other) => turn(one) - turn(other));
            }).flat();
        }

        async function layersOf(group: string, more: Readonly<Record<string, unknown>> = {}): Promise<unknown[]> {
            await copyFile(FIXTURE, join(root, "cells.parquet"));
            const { figure } = await drawnCard(viewOf("cells.parquet", { type: "embedding", x: "umap_1", y: "umap_2", group }, more));
            return seriesOf(figure?.option ?? {})
                .map((series) => series.name)
                .filter((name) => name !== "Category names");
        }

        it("draws its groups in the order of the categories, and a category with no cell counts", async () => {
            expect(await layersOf("cell_type")).toEqual(await turnsOf("cell_type", CATEGORIES));
        });

        it("keeps the order of the categories under a filter", async () => {
            const filters = [{ kind: "set", column: "cell_type", values: ["NK"], exclude: true }];

            expect(await layersOf("cell_type", { filters })).toEqual(await turnsOf("cell_type", CATEGORIES, (group) => group !== "NK"));
        });

        it.each([
            ["note", ["T cell", "NK", "B cell"]],
            ["treated", ["false", "true"]],
        ])("draws the groups of `%s`, a column with no categories, in the order of their first cells", async (column, first) => {
            expect(await layersOf(column)).toEqual(await turnsOf(column, first));
        });
    });

    describe("scenario: A member that the picture leaves out", () => {
        const set = { axes: { x: { min: -2, max: 2 } }, labels: { top: 3 }, look: { hiddenGroups: ["Up"] } };
        const selection = { rule: { kind: "row", row: 0, name: "UP1" } };
        const open = ViewTurnReferenceSchema.parse({
            kind: "view",
            version: 1,
            active: { tab: "t", view: viewOf("/analysis-a/genes.csv", VOLCANO, { selection }) },
            screen: { theme: "dark", width: 900, height: 600 },
        });
        const messages: ModelMessage[] = [{ role: "user", content: "Hide the ones that go up" }, ...referenceRecords([open])];

        type LeftOutCase = readonly [name: string, view: ViewText, turn: readonly ModelMessage[] | undefined, leftOut: ViewFacts["leftOut"]];
        // A picture starts a process, thus each test draws one.
        it.each<LeftOutCase>([
            ["a volcano plot leaves out no member", viewOf("genes.csv", VOLCANO, set), undefined, []],
            ["the picture leaves out the selection of the open view", viewOf("genes.csv", VOLCANO, set), messages, ["selection"]],
        ])("%s", async (_name, view, turn, leftOut) => {
            await writeFile(join(root, "genes.csv"), csvOf(GENE_ROWS));

            expect((await drawnCard(view, undefined, turn)).facts.leftOut).toEqual(leftOut);
        });
    });

    it("the text size of a figure that the harness draws whole is in its picture", async () => {
        const figure = FIGURE_CASES.find(({ view }) => view.chart.type === "forest");
        if (figure === undefined) throw new Error("no case is a forest plot");
        await writeCase(figure);
        const sizesOf = async (textSize: "large" | null): Promise<string[]> => {
            const { markup, facts } = await drawnCard({ ...figure.view, look: { textSize } });
            expect(facts.leftOut).toEqual([]);
            const sizes = markup
                .split("font-size:")
                .slice(1)
                .map((text) => text.slice(0, text.indexOf("px")).trim());
            return [...new Set(sizes)];
        };

        expect(await sizesOf(null)).toEqual(["12"]);
        expect(await sizesOf("large")).toEqual(["15"]);
    });

    it("the picture shows the genes at the ends of a range", async () => {
        await writeFile(join(root, "genes.csv"), csvOf(GENE_ROWS));

        const { facts } = await drawnCard(viewOf("genes.csv", VOLCANO, { filters: [{ kind: "range", column: "padj", from: 0.001, to: 0.02 }] }));

        expect(facts.rows).toEqual({ file: 11, shown: 5 });
    });

    it("scenario: Each filter together leaves no row", async () => {
        await writeFile(join(root, "genes.csv"), csvOf(GENE_ROWS));
        const filters = [
            { kind: "number", column: "effect", test: "greaterThan", value: 0 },
            { kind: "number", column: "effect", test: "lessThan", value: 0 },
        ];

        expect(await refusalOf(viewOf("genes.csv", VOLCANO, { filters }))).toBe(
            "no row passes the filters of the view, and the file has 11 rows; nothing was drawn",
        );
    });

    it("scenario: The file has other rows now", async () => {
        await writeFile(join(root, "genes.csv"), csvOf(GENE_ROWS));

        expect(await refusalOf(viewOf("genes.csv", VOLCANO, { filters: [{ kind: "rows", rows: [{ row: 1, name: "TP53" }] }] }))).toBe(
            'the view names the row 1 as "TP53", and the file has "UP2" there; the file changed',
        );
    });
});

describe("a view that does not draw", () => {
    it("scenario: A wrong column", async () => {
        await writeFile(join(root, "wrong.csv"), csvOf(heatmapRows(2, 2)));
        const tree = { dataPath: "wrong.csv", parent: "from", child: "gene", height: "z" };

        expect(await refusalOf(viewOf("wrong.csv", { ...HEATMAP, value: "score" }))).toBe(
            "/analysis-a/wrong.csv has no column score; its columns are gene, sample, z",
        );
        expect(await refusalOf(viewOf("wrong.csv", { ...HEATMAP, tracks: ["arm"] }))).toContain("has no column arm");
        expect(await refusalOf(viewOf("wrong.csv", { ...HEATMAP, trees: { y: tree } }))).toContain("has no column from");
        expect(await refusalOf(viewOf("wrong.csv", HEATMAP, { filters: [{ kind: "blank", column: "batch" }] }))).toContain("has no column batch");
    });

    it("scenario: A table over the limit", async () => {
        const rows = Array.from({ length: 200_000 }, (_, i) => `G${String(i)},${String(i % 7)},0.5`);
        await writeFile(join(root, "over.csv"), ["gene,effect,padj", ...rows].join("\n"));

        const result = await tools().draw(viewOf("over.csv", VOLCANO));

        const refusal = {
            shown: false,
            reason: "/analysis-a/over.csv has 200000 rows with 600000 cells in the used columns, over the limit of 500000 cells; nothing was drawn, and you did not see a picture; make a smaller table with a run, or name fewer columns",
        };
        expect(result).toEqual(withToolCallRecord(refusal, readToolCallRecord(result)));
        expect(readToolResultImages(result)).toEqual([]);
    });

    it("the cells of a view have one limit", async () => {
        const valuesOf = (count: number) => ["v", ...Array.from({ length: count }, (_, i) => String(i % 97))].join("\n");
        await writeFile(join(root, "at.csv"), valuesOf(500_000));
        await writeFile(join(root, "past.csv"), valuesOf(500_001));

        expect((await drawnCard(viewOf("at.csv", { type: "histogram", x: "v" }))).facts.rows).toEqual({ file: 500_000, shown: 500_000 });
        expect(await refusalOf(viewOf("past.csv", { type: "histogram", x: "v" }))).toStartWith(
            "/analysis-a/past.csv has 500001 rows with 500001 cells in the used columns, over the limit of 500000 cells; nothing was drawn",
        );
    });

    it("the bytes of a view have one limit", async () => {
        const chart = { type: "histogram", x: "z" };
        await writeFile(join(root, "at.csv"), paddedCsv(heatmapRows(300, 300), 16 * MIB));
        await writeFile(join(root, "past.csv"), paddedCsv(heatmapRows(300, 300), 16 * MIB + 1));

        expect((await drawnCard(viewOf("at.csv", chart))).facts.rows.shown).toBe(90_000);
        expect(await refusalOf(viewOf("past.csv", chart))).toStartWith("/analysis-a/past.csv is 16777217 bytes, over the 16 MiB cap");
    });

    const SHARED = "the files of the view hold at most 16 MiB together; nothing was drawn, and you did not see a picture";
    const heatmapWith = (table: string, tree: string) => viewOf(table, { ...HEATMAP, trees: { y: treeAt(tree) } });

    it("a table and its trees share the limit of the bytes", async () => {
        const rows = heatmapRows(100, 100);
        const tree = Array.from({ length: 100 }, (_, i) => ({ parent: "root", child: `GENE${String(i)}`, height: 1 }));
        await writeFile(join(root, "wide.csv"), paddedCsv(rows, 9 * MIB));
        await writeFile(join(root, "rest.csv"), paddedCsv(tree, 7 * MIB));
        await writeFile(join(root, "past.csv"), paddedCsv(tree, 7 * MIB + 1));

        expect((await drawnCard(heatmapWith("wide.csv", "rest.csv"))).facts.rows.shown).toBe(10_000);
        // The host reads no more of a file than the rest of the limit.
        expect(await refusalOf(heatmapWith("wide.csv", "past.csv"))).toStartWith(
            `/analysis-a/past.csv is 7340033 bytes, over the 7 MiB cap of a script read; ${SHARED}`,
        );
    });

    it("a lollipop and its track share the limit of the bytes", async () => {
        await writeFile(join(root, "stems.csv"), paddedCsv([{ position: 600, n: 40 }], 9 * MIB));
        await writeFile(join(root, "past.csv"), paddedCsv([{ from: 1, to: 9, name: "RBD" }], 7 * MIB + 1));
        const track = { dataPath: "past.csv", start: "from", end: "to", label: "name" };

        expect(await refusalOf(viewOf("stems.csv", { type: "lollipop", x: "position", y: "n", track }))).toContain(SHARED);
    });

    it.each([
        ["9 MiB", 9 * MIB],
        ["17 MiB", 17 * MIB],
    ])("a gzip tree of %s counts with its decompressed bytes", async (_name, bytes) => {
        await writeFile(join(root, "wide.csv.gz"), gzipSync(paddedCsv(heatmapRows(100, 100), 9 * MIB)));
        await writeFile(join(root, "tree.csv.gz"), gzipSync(paddedCsv(TREE_ROWS, bytes)));

        expect(await refusalOf(heatmapWith("wide.csv.gz", "tree.csv.gz"))).toStartWith(SHARED);
    });

    it("a gzip file over the limit of the bytes is not read", async () => {
        await writeFile(join(root, "large.csv.gz"), Buffer.alloc(16 * MIB + 1));

        expect(await refusalOf(viewOf("large.csv.gz", HEATMAP))).toStartWith("/analysis-a/large.csv.gz is 16777217 bytes, over the 16 MiB cap");
    });

    it("a table and its trees share the limit of the cells", async () => {
        await writeFile(join(root, "cells.csv"), csvOf(heatmapRows(2, 83_333)));
        await writeFile(join(root, "tree.csv"), csvOf(TREE_ROWS));

        expect(await refusalOf(viewOf("cells.csv", { ...HEATMAP, trees: { y: treeAt("tree.csv") } }))).toStartWith(
            "the files of the view hold 500004 cells in the used columns, over the limit of 500000 cells; nothing was drawn, and you did not see a picture",
        );
    });

    it("a draw that passes its time gives this as the reason", async () => {
        await writeFile(join(root, "genes.csv"), csvOf(GENE_ROWS));

        const drawn = await drawView(tableView(viewOf("genes.csv", VOLCANO)), undefined, {
            ...tools().files,
            draw: createDrawView(resolveReportAssetFromInstallation, { drawMs: 1 }),
            signal: undefined,
            onRead: () => undefined,
        });

        expect(drawn._unsafeUnwrapErr()).toEqual({ kind: "no_picture", reason: `the chart has more marks than a picture can hold; ${LESS}` });
    });

    it("refuses a chart with an overly long name before rasterization instead of advising fewer points", async () => {
        await writeFile(join(root, "long.csv"), csvOf([{ cat: "x".repeat(25_000), val: 1 }]));

        const reason = await refusalOf(viewOf("long.csv", { type: "bar", x: "cat", y: "val" }));

        expect(reason).toContain("too long for a picture");
        expect(reason).not.toContain("more marks");

        await writeFile(join(root, "amps.csv"), csvOf([{ cat: "&".repeat(4_500), val: 1 }]));
        const ampDrawn = await drawView(tableView(viewOf("amps.csv", { type: "bar", x: "cat", y: "val" })), undefined, {
            ...tools().files,
            draw: createDrawView(resolveReportAssetFromInstallation),
            signal: undefined,
            onRead: () => undefined,
        });
        expect(ampDrawn.isOk()).toBe(true);
    });

    describe("the host reads the answer of the worker as data from outside", () => {
        const png = Buffer.from("89504e470d0a1a0a", "hex");
        const facts = { rows: { file: 1, shown: 1 }, groups: [], names: [], leftOut: [] };
        const good = { kind: "card", card: JSON.stringify({ markup: "<svg/>" }), png, facts };
        const errorOf = async (answer: unknown, path = "genes.csv"): Promise<string> => {
            const draw: DrawView = () => Promise.resolve(ok(AnyAnswer.parse(answer)));
            const drawn = await drawView(tableView(viewOf(path, VOLCANO)), undefined, { ...tools().files, draw, signal: undefined, onRead: () => undefined });
            return drawn.isErr() ? drawn.error.reason : "drawn";
        };

        it("an answer in its form passes", async () => {
            expect(await errorOf(good)).toBe("drawn");
            expect(await errorOf({ kind: "unreadable", detail: "a reason" })).toBe("a reason");
            expect(await errorOf({ kind: "file", path: "genes.csv", refusal: { kind: "missing_columns", missing: ["p"], columns: ["q"] } })).toBe(
                "genes.csv has no column p; its columns are q",
            );
        });

        it("a long reason is cut, and a long list of columns names how many are left out", async () => {
            const columns = Array.from({ length: 5_000 }, (_, i) => `c${String(i)}`);
            const missing = { kind: "missing_columns", missing: ["p".repeat(1_000)], columns };

            expect(await errorOf({ kind: "unreadable", detail: "d".repeat(100_000) })).toBe(`${"d".repeat(999)}…`);
            expect(await errorOf({ kind: "file", path: "genes.csv", refusal: missing })).toBe(
                `genes.csv has no column ${"p".repeat(199)}…; its columns are ${columns.slice(0, 200).join(", ")}, and 4800 more`,
            );
        });

        it("two lists of long column names fit in one tool result", async () => {
            const names = Array.from({ length: 5_000 }, (_, i) => `${String(i)}${"n".repeat(400)}`);

            const reason = await errorOf({ kind: "file", path: "genes.csv", refusal: { kind: "missing_columns", missing: names, columns: names } });

            expect(reason.length).toBeLessThan(TOOL_RESULT_CAP);
            expect(reason.split("; its columns are ").map((list) => list.slice(list.lastIndexOf(", ")))).toEqual([", and 4941 more", ", and 4941 more"]);
        });

        it("the reason names the file inside a gzip file by its path, and not by the answer", async () => {
            const refusal = { kind: "unparsable" };

            for (const path of ["genes.csv", "genes.csv.gz"])
                expect(await errorOf({ kind: "file", path, entry: "other.parquet", refusal }, path)).toStartWith("genes.csv did not parse as csv");
        });

        it.each([
            ["a list of left out members with one of them two times", { ...good, facts: { ...facts, leftOut: ["axes", "axes"] } }],
            ["a negative count of bytes", { kind: "file", path: "genes.csv", refusal: { kind: "entry", refusal: { kind: "too_large", bytes: -1 } } }],
            [
                "a negative count in a refusal over the budget",
                { kind: "file", path: "genes.csv", refusal: { kind: "over_budget", cells: -1, budget: 1, columns: [], totalRows: 1 } },
            ],
            ["a card that is no JSON", { ...good, card: "{" }],
            ["a card with no markup", { ...good, card: "{}" }],
            ["a card that is no text", { ...good, card: 7 }],
            ["a card over its limit", { ...good, card: JSON.stringify({ markup: "<svg/>", title: "t".repeat(TOOL_OUTPUT_KEEP_MAX) }) }],
            ["a markup over its limit", { ...good, card: JSON.stringify({ markup: "m".repeat(MIB + 1) }) }],
            ["a picture that is a text", { ...good, png: "a text" }],
            ["a picture that is no PNG", { ...good, png: new Uint8Array([1]) }],
            ["no facts", { ...good, facts: undefined }],
            ["a negative count", { ...good, facts: { ...facts, rows: { file: -1, shown: 0 } } }],
            ["too many groups", { ...good, facts: { ...facts, groups: Array.from({ length: 51 }, () => ({ name: "a", rows: 1 })) } }],
            ["too many names", { ...good, facts: { ...facts, names: Array.from({ length: 101 }, String) } }],
            ["a list of left out members over its limit", { ...good, facts: { ...facts, leftOut: ["axes", "axes", "axes", "axes", "axes"] } }],
            ["a name over its limit", { ...good, facts: { ...facts, names: ["n".repeat(300)] } }],
            ["a group with a name over its limit", { ...good, facts: { ...facts, groups: [{ name: "n".repeat(300), rows: 1 }] } }],
            [
                "a card that grows in the store",
                { ...good, card: `{"markup":"<svg/>","figure":{"type":"box","heightPx":1,"option":{"a":[${"1e20,".repeat(200_000)}1]}}}` },
            ],
            ["a refusal of a file that the view does not name", { kind: "file", path: "other.csv", refusal: { kind: "unparsable" } }],
            ["a negative count of cells", { kind: "over_cells", cells: -1 }],
            ["a refusal with no text", { kind: "unreadable", detail: 7 }],
            ["a refusal of a file with no reason", { kind: "file", path: "a.csv" }],
            ["a refusal of a file with another reason", { kind: "file", path: "a.csv", refusal: { kind: "missing_columns" } }],
            ["a count of cells that is a text", { kind: "over_cells", cells: "many" }],
            ["another kind", { kind: "other" }],
        ])("%s is a reason", async (_name, answer) => {
            expect(await errorOf(answer)).toBe("the picture did not draw, because the worker gave an answer in another form");
        });
    });

    it("a view with no chart gives a reason", async () => {
        await writeFile(join(root, "genes.csv"), csvOf(GENE_ROWS));

        const drawn = await drawView(tableView(viewOf("genes.csv", null)), undefined, {
            ...tools().files,
            draw: createDrawView(resolveReportAssetFromInstallation),
            signal: undefined,
            onRead: () => undefined,
        });

        expect(drawn._unsafeUnwrapErr().reason).toStartWith("the view names no chart");
    });

    it.each([
        ["empty.csv", "the file has 0 rows"],
        ["none.csv", "none.csv: no file is there"],
        ["../outside.csv", "../outside.csv: the path has a `..` segment"],
        ["cells.h5ad", "cells.h5ad has no table format"],
    ])("a file that gives no rows: %s", async (path, reason) => {
        await writeFile(join(root, "empty.csv"), "gene,sample,z\n");
        await writeFile(join(root, "cells.h5ad"), "HDF");

        expect(await refusalOf(viewOf(path, HEATMAP))).toContain(reason);
    });

    it("gives the reason of the figure code", async () => {
        await writeFile(join(root, "twice.csv"), "gene,sample,z\nG1,S1,1\nG1,S1,2\n");

        expect(await refusalOf(viewOf("twice.csv", HEATMAP))).toContain("G1");
    });

    it("an optional column with no value is no column", async () => {
        await writeFile(join(root, "plain.csv"), "arm,v\na,1\na,2\nb,3\nb,5\n");

        expect((await drawnCard(viewOf("plain.csv", { type: "violin", x: "arm", y: "v", group: undefined }))).figure?.type).toBe("violin");
    });

    it.each([
        ["volcano", { x: "effect", y: "p" }],
        ["ma", { x: "mean", y: "effect", p: "p" }],
        ["manhattan", { x: "mean", y: "p", group: "chromosome" }],
    ])("scenario: A column of logarithms, in a %s", async (type, columns) => {
        const csv = (p: string) => `effect,mean,chromosome,p\n1,10,1,0.5\n-2,20,1,${p}\n3,30,2,1\n0.5,40,2,\n0.1,50,2,0\n`;
        await writeFile(join(root, "logs.csv"), csv("5.2"));
        await writeFile(join(root, "p.csv"), csv("0.0000063"));

        expect(await refusalOf(viewOf("logs.csv", { type, ...columns }))).toBe(
            'The column "p" holds 5.2, and a p value is from 0 to 1. Give the p value itself, not its logarithm.',
        );
        expect((await drawnCard(viewOf("p.csv", { type, ...columns }))).figure?.type).toBe(type);
    });
});

describe("the check of the input", () => {
    const issuesOf = (chart: unknown) => CalledViewSchema.safeParse(calledOf(viewOf("a.csv", chart))).error?.issues;

    it("a lone confidence limit and a tree with no axis fail", () => {
        const km = { type: "km", x: "months", y: "survival" };
        const messagesOf = (chart: unknown) => issuesOf(chart)?.map(({ message }) => message);

        expect(messagesOf({ ...km, low: "low" })).toEqual(["Give `low` and `high` together."]);
        expect(messagesOf({ ...km, high: "high" })).toEqual(["Give `low` and `high` together."]);
        expect(messagesOf({ ...HEATMAP, trees: {} })).toEqual(["Give the tree of `x`, of `y`, or both."]);
        expect(messagesOf({ ...km, low: "low", high: "high" })).toBeUndefined();
    });

    it("scenario: One threshold of a volcano plot", () => {
        const volcano = { type: "volcano", x: "effect", y: "p" };
        const pathsOf = (thresholds: unknown) => issuesOf({ ...volcano, thresholds })?.map(({ path }) => path.join("."));

        expect(pathsOf({ effect: 1 })).toEqual(["chart.thresholds.significance"]);
        expect(pathsOf({ significance: 0.05 })).toEqual(["chart.thresholds.effect"]);
        expect(pathsOf({ significance: 0.05, effect: 1 })).toBeUndefined();
        for (const significance of [0, 1.1]) expect(pathsOf({ significance, effect: 1 })).toEqual(["chart.thresholds.significance"]);
        expect(pathsOf({ significance: 1, effect: 1 })).toBeUndefined();
    });

    it("the threshold of an MA plot and the band of a QQ plot keep their rules", () => {
        const ma = { type: "ma", x: "mean", y: "effect", p: "p" };
        const qq = { type: "qq", x: "expected", y: "observed" };

        expect(issuesOf({ ...ma, thresholds: { significance: 0.1 } })).toBeUndefined();
        expect(issuesOf({ ...ma, thresholds: { significance: 0.1, effect: 1 } })?.map(({ code }) => code)).toEqual(["unrecognized_keys"]);
        expect(issuesOf({ ...qq, low: "low", high: "high" })).toBeUndefined();
        for (const lone of [{ low: "low" }, { high: "high" }])
            expect(issuesOf({ ...qq, ...lone })?.map(({ message }) => message)).toEqual(["Give `low` and `high` together."]);
    });

    it("scenario: A column that a figure does not read", () => {
        expect(issuesOf({ type: "roc", x: "fpr", y: "tpr", label: "sample" })?.map(({ code }) => code)).toEqual(["unrecognized_keys"]);
    });
});

describe("the tests of a run on a plot", () => {
    const STEP = "runs/r1/T1S1/output";
    const boxWith = (dataPath: string) => viewOf("values.csv", { type: "box", x: "arm", y: "value", tests: { dataPath, first: "a", second: "b", p: "p" } });
    const values = ["ctrl", "drug"].flatMap((arm, i) => [1, 2, 3, 4, 5].map((value) => ({ arm, value: value + i })));

    beforeAll(async () => {
        await mkdir(join(root, STEP), { recursive: true });
        await writeFile(join(root, "values.csv"), csvOf(values));
        await writeFile(join(root, STEP, "tests.csv"), csvOf([{ a: "ctrl", b: "drug", p: 0.003, method: "Wilcoxon" }]));
        await writeFile(join(root, "tests.csv"), csvOf([{ a: "ctrl", b: "drug", p: 0.003 }]));
    });

    it.each([`${STEP}/tests.csv`, `/analysis-a/${STEP}/tests.csv`])("draws the p value of %s", async (path) => {
        const { markup, facts } = await drawnCard(boxWith(path));

        expect(markup).toContain("p = 0.003");
        expect(facts.leftOut).toEqual([]);
    });

    it.each([
        "tests.csv",
        "conversation-sessions/t1/tests.csv",
        "runs/r1/tests.csv",
        "runs/r1/synthesis/tests.csv",
        "runs/r 1/T1S1/tests.csv",
        "/analysis-a/tests.csv",
    ])("scenario: A table that the agent wrote, at %s", async (path) => {
        const file = join(root, path.replace("/analysis-a/", ""));
        await mkdir(dirname(file), { recursive: true });
        await writeFile(file, "a,b,p\nctrl,drug,0.003\n");

        expect(await refusalOf(boxWith(path))).toContain("a file of a step of a run");
    });

    it("a filter picks the tests by a column that the chart does not read", async () => {
        const tests = [0.003, 0.8].map((p, i) => ({ a: "ctrl", b: "drug", p, gene: `G${String(i)}` }));
        await writeFile(join(root, STEP, "genes.csv"), csvOf(tests));
        await writeFile(join(root, "gene-values.csv"), csvOf(values.map((row) => ({ ...row, gene: "G1" }))));
        const filters = [{ kind: "set", column: "gene", values: ["G1"] }];

        const { markup } = await drawnCard({ ...boxWith(`${STEP}/genes.csv`), source: { path: "gene-values.csv" }, filters });

        expect(markup).toContain("p = 0.8");
        expect(markup).not.toContain("p = 0.003");
    });

    it("the tests share the limits of the bytes and of the cells, with each column of their file", async () => {
        const wide = Array.from({ length: 125_000 }, () => ({ a: "x", b: "y", p: 0.5, unused: 1 }));
        await writeFile(join(root, STEP, "wide.csv"), csvOf(wide));
        await writeFile(join(root, STEP, "padded.csv"), paddedCsv([{ a: "ctrl", b: "drug", p: 0.003 }], 16 * MIB));

        expect(await refusalOf(boxWith(`${STEP}/wide.csv`))).toStartWith(
            "the files of the view hold 500020 cells in the used columns and in each column of the tests",
        );
        expect(await refusalOf(boxWith(`${STEP}/padded.csv`))).toContain("the files of the view hold at most 16 MiB together");
    });

    it("the tests of an analysis that the session cannot read give a reason", async () => {
        expect(await refusalOf(boxWith(`/analysis-b/${STEP}/tests.csv`))).toContain(`/analysis-b/${STEP}/tests.csv`);
    });

    it("a column that the table of the tests does not have gives a reason", async () => {
        const view = viewOf("values.csv", { type: "box", x: "arm", y: "value", tests: { dataPath: `${STEP}/tests.csv`, first: "a", second: "b", p: "padj" } });

        expect(await refusalOf(view)).toContain("padj");
    });
});
