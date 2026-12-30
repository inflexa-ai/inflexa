import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { gzipSync } from "node:zlib";
import type { ModelMessage } from "ai";
import { ok } from "neverthrow";
import { z } from "zod";

import { referenceRecords } from "../../../app/open-view.js";
import { formatOpenView, sanitizeTurnReferences } from "../../../app/turn-references.js";
import type { PresentationPart } from "../../../contracts/chat-parts.js";
import { ChartBlockSchema } from "../../../contracts/report-blocks.js";
import { PresentationPartSchema } from "../../../contracts/schemas/chat-parts.js";
import { DRAW_SLICES, drawSliceOf } from "../../../contracts/cell-draw-order.js";
import { viewText, ViewTurnReferenceSchema } from "../../../contracts/turn-references.js";
import { parseJsonAs } from "../../../lib/parse-json.js";
import { parseUnknownRecord } from "../../../lib/unknown-containers.js";
import { TOOL_OUTPUT_KEEP_MAX, TOOL_RESULT_CAP } from "../../../loop/tool-output.js";
import { makeSession } from "../../../providers/__fixtures__/session.js";
import { decodeTable } from "../../../report-model/production-resolver.js";
import { deriveChartOption, type ChartRow } from "../../../report-render/chart.js";
import { resolveReportAssetFromInstallation } from "../../../report-render/asset-lookup.js";
import { createDrawView, type DrawView } from "../../../report-render/picture.js";
import type { HostTaskAnswer, ViewCardTask } from "../../../workspace/decode-tasks.js";
import { diskReads } from "../../../workspace/__fixtures__/read-access.js";
import { createWorkspaceFilesystem } from "../../../workspace/filesystem.js";
import { EMPTY_PROJECT_VIEW } from "../../../workspace/project-view.js";
import { makeToolContext } from "../../__fixtures__/tool-context.js";
import { readToolResultImages } from "../../define-tool.js";
import { FileViewSchema, type ViewOf } from "../../../contracts/view.js";
import { CalledViewSchema } from "../called-view.js";
import { drawView } from "../draw-view.js";
import { createShowTool } from "../show.js";
import type { PlanRowQuerier } from "../../../state/plans.js";
import { optionArray, seriesOf } from "../../../report-render/test/options.js";
import { contrastRows, FIGURE_CASES, type FigureCase } from "../__fixtures__/figures.js";

const GROUND = '<rect width="100%" height="100%" fill="#ffffff"/>';

let root: string;

beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "draw-view-"));
});

afterAll(async () => {
    await rm(root, { recursive: true, force: true });
});

const NO_PLANS: PlanRowQuerier = { query: () => Promise.resolve({ rows: [], rowCount: 0 }) };

function tableView(view: ViewText): ViewOf<"table"> {
    const parsed = FileViewSchema.parse(view);
    if (parsed.kind !== "table") throw new Error("the test needs a table");
    return parsed;
}

function csvOf(rows: readonly ChartRow[]): string {
    const columns = Object.keys(rows[0] ?? {});
    return [columns, ...rows.map((row) => columns.map((column) => row[column]))].map((cells) => cells.join(",")).join("\n");
}

function tools() {
    const { ctx: base, emitted } = makeToolContext();
    const ctx = { ...base, session: makeSession({ scope: { kind: "analysis", analysisId: "analysis-a", projectId: "p1", threadId: "t1" } }) };
    const workspaceFs = createWorkspaceFilesystem(
        diskReads({ resolveWorkspaceRoot: () => Promise.resolve(root), resolveProjectView: () => Promise.resolve(EMPTY_PROJECT_VIEW) }),
    );
    const show = createShowTool({ pool: NO_PLANS, workspaceFs, resolveAsset: resolveReportAssetFromInstallation });
    return {
        files: { workspaceFs, session: ctx.session },
        emitted,
        draw: async (view: ViewText, title?: string, messages: readonly ModelMessage[] = []) =>
            (await show.execute(show.inputSchema.parse({ views: [{ view: calledOf(view), title }] }), { ...ctx, messages }))._unsafeUnwrap(),
    };
}

type ViewText = { readonly kind: string; readonly source: { readonly path: string }; readonly [member: string]: unknown };
/** The view as the agent names it: with the path in place of the source. */
const calledOf = ({ kind, source, ...members }: ViewText) => ({ kind, path: source.path, ...members });

/** The view of one file, with what a test adds to it. */
function viewOf(path: string, chart: unknown, more: Readonly<Record<string, unknown>> = {}) {
    return { kind: "table", source: { path }, chart, ...more };
}

async function refusalOf(view: ViewText): Promise<string> {
    const result = await tools().draw(view);
    if (result.shown) throw new Error("the view drew");
    return result.reason;
}

async function drawnCard(view: ViewText, title?: string, messages?: readonly ModelMessage[]) {
    const { draw, emitted } = tools();
    const result = await draw(view, title, messages);
    if (!result.shown) throw new Error(`the view did not draw: ${result.reason}`);
    const facts = result.views?.[0]?.facts;
    if (facts === undefined) throw new Error("a drawn view has no facts");
    expect(readToolResultImages(result).map(({ mediaType }) => mediaType)).toEqual(["image/png"]);
    const part = PresentationPartSchema.parse({ type: "data-presentation", ...parseUnknownRecord(parseUnknownRecord(emitted.at(-1))?.data) });
    if (part.content.kind !== "svg") throw new Error(`the card has the kind ${part.content.kind}`);
    const { kind: _kind, ...content } = part.content;
    return { title: part.title, ...content, facts };
}

async function writeCase({ files }: FigureCase): Promise<void> {
    for (const [name, rows] of Object.entries(files)) await writeFile(join(root, name), csvOf(rows));
}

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

function heatmapRows(genes: number, samples: number): ChartRow[] {
    return Array.from({ length: genes * samples }, (_, i) => ({
        gene: `GENE${String(Math.floor(i / samples))}`,
        sample: `S${String(i % samples)}`,
        z: Number((Math.sin(i * 12.9898) * 3).toFixed(3)),
    }));
}

const HEATMAP = { type: "heatmap", x: "sample", y: "gene", value: "z" } as const;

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

/** A CSV text of `bytes` bytes: the rows, and one column that no chart reads for the rest. */
function paddedCsv(rows: readonly ChartRow[], bytes: number): string {
    const [header = "", ...lines] = csvOf(rows).split("\n");
    const padding = bytes - [`${header},pad`, ...lines.map((line) => `${line},`)].join("\n").length;
    const each = Math.floor(padding / lines.length);
    return [`${header},pad`, ...lines.map((line, index) => `${line},${"p".repeat(index === 0 ? padding - each * (lines.length - 1) : each)}`)].join("\n");
}

/** The worker parses the bytes of a file, thus its answer can have any shape. */
const AnyAnswer = z.custom<HostTaskAnswer<ViewCardTask>>(() => true);

const MIB = 1024 * 1024;
const TREE_ROWS = [
    { parent: "root", child: "GENE0", height: 1 },
    { parent: "root", child: "GENE1", height: 1 },
];
const treeAt = (dataPath: string) => ({ dataPath, parent: "parent", child: "child", height: "height" });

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

    it("a Parquet file and a JSON file keep an infinite number, and an integer over 2^53 as text", async () => {
        // The columns: `id` 9007199254740993, 7, 2^53; `effect` Infinity, -Infinity, 1.5; `small` 1, 2^53, -2^53; `v` 1, NaN, null.
        await copyFile(new URL("../__fixtures__/odd.parquet", import.meta.url), join(root, "odd.parquet"));
        await writeFile(join(root, "odd.json"), '[{"v":1,"small":1,"effect":1e400},{"v":2,"small":2,"effect":1.5}]');
        const chart = { type: "scatter", x: "v", y: "small" };
        const shown = async (path: string, filter: unknown) => (await drawnCard(viewOf(path, chart, { filters: [filter] }))).facts.rows.shown;

        expect(await shown("odd.parquet", { kind: "number", column: "effect", test: "greaterThan", value: 1_000 })).toBe(1);
        expect(await shown("odd.json", { kind: "number", column: "effect", test: "greaterThan", value: 1_000 })).toBe(1);
        expect(await shown("odd.parquet", { kind: "set", column: "id", values: ["9007199254740993"] })).toBe(1);
        expect(await shown("odd.parquet", { kind: "number", column: "small", test: "absGreaterThan", value: 0 })).toBe(3);
    });
});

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

    it("scenario: A member that the picture leaves out", async () => {
        await writeFile(join(root, "genes.csv"), csvOf(GENE_ROWS));
        const set = { axes: { x: { min: -2, max: 2 } }, labels: { top: 3 }, look: { hiddenGroups: ["Up"] } };
        const selection = { rule: { kind: "row", row: 0, name: "UP1" } };
        const open = ViewTurnReferenceSchema.parse({
            kind: "view",
            version: 1,
            active: { tab: "t", view: viewOf("/analysis-a/genes.csv", VOLCANO, { selection }) },
            screen: { theme: "dark", width: 900, height: 600 },
        });
        const messages: ModelMessage[] = [{ role: "user", content: "Hide the ones that go up" }, ...referenceRecords([open])];

        expect((await drawnCard(viewOf("genes.csv", VOLCANO, set))).facts.leftOut).toEqual([]);
        expect((await drawnCard(viewOf("genes.csv", VOLCANO, set), undefined, messages)).facts.leftOut).toEqual(["selection"]);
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

        expect(result).toEqual({
            shown: false,
            reason: "/analysis-a/over.csv has 200000 rows with 600000 cells in the used columns, over the limit of 500000 cells; nothing was drawn, and you did not see a picture; make a smaller table with a run, or name fewer columns",
        });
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
        });

        expect(drawn._unsafeUnwrapErr()).toEqual({ kind: "no_picture", reason: `the chart has more marks than a picture can hold; ${LESS}` });
    });

    describe("the host reads the answer of the worker as data from outside", () => {
        const png = Buffer.from("89504e470d0a1a0a", "hex");
        const facts = { rows: { file: 1, shown: 1 }, groups: [], names: [], leftOut: [] };
        const good = { kind: "card", card: JSON.stringify({ markup: "<svg/>" }), png, facts };
        const errorOf = async (answer: unknown, path = "genes.csv"): Promise<string> => {
            const draw: DrawView = () => Promise.resolve(ok(AnyAnswer.parse(answer)));
            const drawn = await drawView(tableView(viewOf(path, VOLCANO)), undefined, { ...tools().files, draw, signal: undefined });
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

const LESS = "nothing was drawn, and you did not see a picture; add a filter, keep the top rows in a smaller table, or show the table itself";

describe("a view has a bounded draw", () => {
    /** The columns hold the row, its half and its quarter, a group of two, and a number. */
    const manyRows = (count: number, nameChars = 0): string =>
        csvOf(
            Array.from({ length: count }, (_, i) => ({
                name: `N${String(i)}`.padEnd(nameChars, "x"),
                pair: `P${String(Math.floor(i / 2))}`.padEnd(nameChars, "x"),
                arm: i % 2 === 0 ? "a" : "b",
                place: i,
                from: (i % 2) * 10,
                to: (i % 2) * 10 + 8,
                value: 1 + ((i * 7919) % 997) / 100,
                low: 0,
                high: 12,
            })),
        );
    const BARS = { x: "pair", y: "value", group: "arm" };
    const LIMITED: ReadonlyArray<readonly [string, object, number]> = [
        ["bar chart has %s bars", { type: "bar", x: "name", y: "value" }, 30_000],
        ["bar chart has %s bars with an error bar", { type: "bar", x: "name", y: "value", low: "low", high: "high" }, 10_000],
        ["stacked bar chart has %s parts", { type: "stacked-bar", ...BARS }, 30_000],
        ["normalized bar chart has %s parts", { type: "normalized-bar", ...BARS }, 30_000],
        ["waterfall plot has %s bars", { type: "waterfall", x: "name", y: "value" }, 30_000],
        ["dot plot has %s dots", { type: "dotplot", x: "arm", y: "pair", size: "value" }, 7_500],
        ["lollipop plot has %s mutations", { type: "lollipop", x: "place", y: "value" }, 20_000],
        ["swimmer plot has %s periods and events", { type: "swimmer", y: "pair", low: "from", high: "to" }, 10_000],
        ["Sankey diagram has %s flows", { type: "sankey", x: "name", y: "arm", value: "value" }, 5_000],
        ["pie has %s slices", { type: "pie", group: "name", value: "value" }, 5_000],
        ["radar chart has %s corners", { type: "radar", x: "pair", y: "value", group: "arm" }, 5_000],
        ["forest plot has %s terms", { type: "forest", y: "name", x: "value", low: "low", high: "high" }, 3_000],
    ];

    it.each(LIMITED)("scenario: A chart with more marks than a picture shows: the %s", async (marks, chart, most) => {
        const path = `over-${String(most)}.csv`;
        await writeFile(join(root, path), manyRows(most + 2));

        expect(await refusalOf(viewOf(path, chart))).toBe(
            `the ${marks.replace("%s", (most + 2).toLocaleString("en-US"))}, and a picture shows at most ${most.toLocaleString("en-US")}; ${LESS}`,
        );
    });

    it.each(LIMITED)("scenario: A chart with as many marks as a picture shows, and long names: the %s", async (_marks, chart, most) => {
        const path = `at-${String(most)}.csv`;
        await writeFile(join(root, path), manyRows(most, 40));

        expect((await tools().draw(viewOf(path, chart))).shown).toBe(true);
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
            expect(result).toEqual({ shown: false, reason: `the forest plot has 12,000 terms, and a picture shows at most 3,000; ${LESS}` });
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
        expect(series.map(({ name }) => name)).toEqual(["Down (6,167)", "Up (6,166)", "Below a threshold (2,667)", "Point names"]);
        expect(optionArray(series[3] ?? {}, "data")).toHaveLength(8);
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
