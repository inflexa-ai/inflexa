import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { err, ok } from "neverthrow";
import type { Pool } from "pg";

import { withSchema } from "../../../__tests__/setup/postgres.js";
import type { PresentationPart } from "../../../contracts/chat-parts.js";
import { ChartBlockSchema } from "../../../contracts/report-blocks.js";
import { PresentationPartSchema } from "../../../contracts/schemas/chat-parts.js";
import { parseJsonAs } from "../../../lib/parse-json.js";
import { parseUnknownRecord } from "../../../lib/unknown-containers.js";
import { TOOL_OUTPUT_KEEP_MAX } from "../../../loop/tool-output.js";
import { makeSession } from "../../../providers/__fixtures__/session.js";
import { deriveChartOption, type ChartRow } from "../../../report-render/chart.js";
import { createDrawFigure } from "../../../report-render/picture.js";
import { createToolOutputStore } from "../../../state/tool-outputs.js";
import { diskReads } from "../../../workspace/__fixtures__/read-access.js";
import { createWorkspaceFilesystem } from "../../../workspace/filesystem.js";
import { EMPTY_PROJECT_VIEW } from "../../../workspace/project-view.js";
import { makeToolContext } from "../../__fixtures__/tool-context.js";
import { readToolResultImages } from "../../define-tool.js";
import { createDrawChartTool } from "../draw-chart.js";
import { drawFigure } from "../draw-figure.js";
import { optionArray, seriesOf } from "../../../report-render/test/options.js";
import { contrastRows, FIGURE_CASES, type FigureCase } from "../__fixtures__/figures.js";
import { createShowUserTool } from "../show-user.js";

const GROUND = '<rect width="100%" height="100%" fill="#ffffff"/>';

let pool: Pool;
let drop: () => Promise<void>;
let root: string;

beforeAll(async () => {
    ({ pool, drop } = await withSchema("draw_figure"));
    root = await mkdtemp(join(tmpdir(), "draw-figure-"));
});

afterAll(async () => {
    await drop();
    await rm(root, { recursive: true, force: true });
});

function csvOf(rows: readonly ChartRow[]): string {
    const columns = Object.keys(rows[0] ?? {});
    return [columns, ...rows.map((row) => columns.map((column) => row[column]))].map((cells) => cells.join(",")).join("\n");
}

function tools() {
    const { ctx: base, emitted } = makeToolContext();
    const ctx = { ...base, session: makeSession({ scope: { kind: "analysis", analysisId: "analysis-a", projectId: "p1", threadId: "t1" } }) };
    const toolOutputStore = createToolOutputStore(pool);
    const workspaceFs = createWorkspaceFilesystem(
        diskReads({ resolveWorkspaceRoot: () => Promise.resolve(root), resolveProjectView: () => Promise.resolve(EMPTY_PROJECT_VIEW) }),
    );
    const drawChart = createDrawChartTool({ workspaceFs, toolOutputStore });
    const showUser = createShowUserTool({ toolOutputStore });
    return {
        drawChart,
        draw: async (figure: unknown, title?: string) => (await drawChart.execute(drawChart.inputSchema.parse({ title, figure }), ctx))._unsafeUnwrap(),
        show: async (chartId: string) => {
            (await showUser.execute({ kind: "echart", chartId }, ctx))._unsafeUnwrap();
            const part = PresentationPartSchema.parse({ type: "data-presentation", ...parseUnknownRecord(parseUnknownRecord(emitted.at(-1))?.data) });
            if (part.content.kind !== "svg") throw new Error(`the card has the kind ${part.content.kind}`);
            return { title: part.title, ...part.content };
        },
    };
}

async function refusalOf(figure: unknown): Promise<string> {
    const result = await tools().draw(figure);
    if (result.outcome !== "refused") throw new Error("the figure drew");
    return result.reason;
}

async function cardOf(figure: unknown, title?: string) {
    const { draw, show } = tools();
    const result = await draw(figure, title);
    if (result.outcome !== "drawn") throw new Error(`the figure did not draw: ${result.reason}`);
    expect(readToolResultImages(result).map(({ mediaType }) => mediaType)).toEqual(["image/png"]);
    return show(result.chartId);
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

describe("draw_chart with a figure", () => {
    it.each(FIGURE_CASES.map((one) => [one.figure.type, one] as const))("draws a %s, and its card has the picture and the option", async (type, one) => {
        await writeCase(one);

        const { title, markup, figure } = await cardOf(one.figure, "A figure");

        expect(title).toBe("A figure");
        expect(markup).toStartWith("<svg");
        expect(markup.slice(markup.indexOf(">") + 1)).toStartWith(GROUND);
        expect(markup).not.toContain("<image");
        expect(figure?.type).toBe(type);
        expect(figure?.heightPx).toBeGreaterThan(0);
        expect(figure?.option.title).toBeUndefined();
    });

    // The web clients do their tests with these files. `WRITE_FIGURE_PARTS=1 bun test <this file>` writes them again.
    it.each(FIGURE_CASES.map((one) => [one.figure.type, one] as const))("the fixture of the %s part is what the tools give", async (type, one) => {
        await writeCase(one);
        const { title, ...content } = await cardOf(one.figure, `A ${type} figure`);
        const part = PresentationPartSchema.parse({ type: "data-presentation", id: `figure-${type}`, title, content });
        const file = new URL(`../__fixtures__/figure-parts/${type}.json`, import.meta.url);
        if (process.env.WRITE_FIGURE_PARTS === "1") await writeFile(file, `${JSON.stringify(part, null, 4)}\n`);

        expect(comparable(parseJsonAs(await readFile(file, "utf8"), PresentationPartSchema))).toEqual(comparable(part));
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

        const { figure } = await cardOf({ ...HEATMAP, dataPath: "same.csv", labels: { z: "Row z-score" } });

        const ofReport = deriveChartOption(block, rows, ["sample", "gene", "z"])._unsafeUnwrap();
        expect(JSON.stringify(figure?.option)).toBe(JSON.stringify(ofReport));
    });

    it("scenario: A survival curve with its risk table", async () => {
        const km = FIGURE_CASES.find(({ figure }) => figure.type === "km");
        if (km === undefined) throw new Error("no case has the type km");
        await writeCase(km);

        const { markup } = await cardOf(km.figure);

        for (const text of ["treated", "control", "97", "88"]) expect(markup).toContain(`>${text}</text>`);
    });

    it("scenario: The agent shows a drawn figure after its file changed", async () => {
        await writeFile(join(root, "moves.csv"), csvOf(heatmapRows(3, 3)));
        const { draw, show } = tools();
        const result = await draw({ ...HEATMAP, dataPath: "moves.csv" });
        await writeFile(join(root, "moves.csv"), "gone\n1\n");
        if (result.outcome !== "drawn") throw new Error(result.reason);

        expect((await show(result.chartId)).markup).toContain(">GENE2</text>");
    });

    it("a cell of the file is text in the picture, never markup", async () => {
        await writeFile(join(root, "hostile.csv"), 'gene,sample,z\n<script>alert(1)</script>,"a"" onload=""x",1\nG2,{a|b},2\n');

        const { markup } = await cardOf({ ...HEATMAP, dataPath: "hostile.csv" });

        expect(markup).toContain("&lt;script&gt;");
        expect(markup).not.toContain("<script");
        expect(markup).not.toContain('onload="');
    });
});

describe("a figure that does not draw", () => {
    it("scenario: A wrong column", async () => {
        await writeFile(join(root, "wrong.csv"), csvOf(heatmapRows(2, 2)));
        const tree = { dataPath: "wrong.csv", parent: "from", child: "gene", height: "z" };

        expect(await refusalOf({ ...HEATMAP, value: "score", dataPath: "wrong.csv" })).toBe("wrong.csv has no column score; its columns are gene, sample, z");
        expect(await refusalOf({ ...HEATMAP, tracks: ["arm"], dataPath: "wrong.csv" })).toContain("has no column arm");
        expect(await refusalOf({ ...HEATMAP, dataPath: "wrong.csv", trees: { y: tree } })).toContain("has no column from");
    });

    it("scenario: A table with too many rows", async () => {
        await writeFile(join(root, "long.csv"), ["arm,v", ...Array.from({ length: 20_001 }, (_, i) => `a,${String(i % 7)}`)].join("\n"));

        expect(await refusalOf({ type: "violin", dataPath: "long.csv", x: "arm", y: "v" })).toBe(
            "long.csv has 20001 rows, over the limit of 20000 for a figure; make a smaller CSV with run_script",
        );
    });

    it.each([
        ["empty.csv", "empty.csv has no rows"],
        ["none.csv", "none.csv does not exist"],
        ["../outside.csv", "is not an analysis-rooted path"],
        ["de.parquet", "is not a CSV file"],
    ])("a file that gives no rows: %s", async (dataPath, reason) => {
        await writeFile(join(root, "empty.csv"), "gene,sample,z\n");

        expect(await refusalOf({ ...HEATMAP, dataPath })).toContain(reason);
    });

    it("gives the reason of the figure code", async () => {
        await writeFile(join(root, "twice.csv"), "gene,sample,z\nG1,S1,1\nG1,S1,2\n");

        expect(await refusalOf({ ...HEATMAP, dataPath: "twice.csv" })).toContain("G1");
    });

    it("an optional column with no value is no column", async () => {
        await writeFile(join(root, "plain.csv"), "arm,v\na,1\na,2\nb,3\nb,5\n");

        expect((await cardOf({ type: "violin", dataPath: "plain.csv", x: "arm", y: "v", group: undefined })).figure?.type).toBe("violin");
    });

    it("a lone confidence limit and a tree with no axis fail the check of the input", () => {
        const { inputSchema } = tools().drawChart;
        const km = { type: "km", dataPath: "a.csv", x: "months", y: "survival" };

        const messagesOf = (figure: unknown) => inputSchema.safeParse({ figure }).error?.issues.map(({ message }) => message);

        expect(messagesOf({ ...km, low: "low" })).toEqual(["Give `low` and `high` together."]);
        expect(messagesOf({ ...km, high: "high" })).toEqual(["Give `low` and `high` together."]);
        expect(messagesOf({ ...HEATMAP, dataPath: "a.csv", trees: {} })).toEqual(["Give the tree of `x`, of `y`, or both."]);
        expect(inputSchema.safeParse({ figure: { ...km, low: "low", high: "high" } }).success).toBe(true);
    });

    it("scenario: One threshold of a volcano plot", () => {
        const { inputSchema } = tools().drawChart;
        const volcano = { type: "volcano", dataPath: "a.csv", x: "effect", y: "p" };
        const pathsOf = (figure: unknown) => inputSchema.safeParse({ figure }).error?.issues.map(({ path }) => path.join("."));

        expect(pathsOf({ ...volcano, thresholds: { effect: 1 } })).toEqual(["figure.thresholds.significance"]);
        expect(pathsOf({ ...volcano, thresholds: { significance: 0.05 } })).toEqual(["figure.thresholds.effect"]);
        expect(pathsOf({ ...volcano, thresholds: { significance: 0.05, effect: 1 } })).toBeUndefined();
        for (const significance of [0, 1.1])
            expect(pathsOf({ ...volcano, thresholds: { significance, effect: 1 } })).toEqual(["figure.thresholds.significance"]);
        expect(pathsOf({ ...volcano, thresholds: { significance: 1, effect: 1 } })).toBeUndefined();
    });

    it("the threshold of an MA plot and the band of a QQ plot keep their rules", () => {
        const { inputSchema } = tools().drawChart;
        const isTaken = (figure: unknown): boolean => inputSchema.safeParse({ figure }).success;
        const ma = { type: "ma", dataPath: "a.csv", x: "mean", y: "effect", p: "p" };
        const qq = { type: "qq", dataPath: "a.csv", x: "expected", y: "observed" };

        expect([isTaken({ ...ma, thresholds: { significance: 0.1 } }), isTaken({ ...ma, thresholds: { significance: 0.1, effect: 1 } })]).toEqual([
            true,
            false,
        ]);
        expect([isTaken({ ...qq, low: "low", high: "high" }), isTaken({ ...qq, low: "low" }), isTaken({ ...qq, high: "high" })]).toEqual([true, false, false]);
    });

    it("scenario: A column that a figure does not read", () => {
        const roc = { type: "roc", dataPath: "a.csv", x: "fpr", y: "tpr", label: "sample" };

        expect(
            tools()
                .drawChart.inputSchema.safeParse({ figure: roc })
                .error?.issues.map(({ code }) => code),
        ).toEqual(["unrecognized_keys"]);
    });

    it.each([
        ["volcano", { x: "effect", y: "p" }],
        ["ma", { x: "mean", y: "effect", p: "p" }],
        ["manhattan", { x: "mean", y: "p", group: "chromosome" }],
    ])("scenario: A column of logarithms, in a %s", async (type, columns) => {
        const csv = (p: string) => `effect,mean,chromosome,p\n1,10,1,0.5\n-2,20,1,${p}\n3,30,2,1\n0.5,40,2,\n0.1,50,2,0\n`;
        await writeFile(join(root, "logs.csv"), csv("5.2"));
        await writeFile(join(root, "p.csv"), csv("0.0000063"));

        expect(await refusalOf({ type, dataPath: "logs.csv", ...columns })).toBe(
            'The column "p" holds 5.2, and a p value is from 0 to 1. Give the p value itself, not its logarithm.',
        );
        expect((await cardOf({ type, dataPath: "p.csv", ...columns })).figure?.type).toBe(type);
    });

    it("scenario: Both forms in one call, or none", () => {
        const { inputSchema } = tools().drawChart;
        const figure = { ...HEATMAP, dataPath: "a.csv" };

        expect(inputSchema.safeParse({ figure }).success).toBe(true);
        for (const input of [{}, { spec: {}, figure }, { figure, dataPath: "a.csv" }]) {
            expect(inputSchema.safeParse(input).error?.issues.map(({ code }) => code)).toEqual(["custom"]);
        }
        expect(inputSchema.safeParse({ figure: { ...figure, group: "arm" } }).error?.issues.map(({ code }) => code)).toEqual(["unrecognized_keys"]);
    });
});

describe("a figure has a bounded draw", () => {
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
            const result = await draw({ type: "forest", dataPath: "many.csv", y: "term", x: "ratio", low: "low", high: "high" });
            expect(result).toEqual({ outcome: "refused", reason: "the picture did not draw (out of memory); plot fewer points" });
        } finally {
            clearInterval(beat);
        }

        expect(Math.max(longestMs, performance.now() - last)).toBeLessThan(500);
    });

    it("the message to the worker holds each column name of a table and of a tree one time", async () => {
        const long = (name: string) => name.padEnd(1_000, "-");
        const rows = Array.from({ length: 2_000 }, (_, i) => ({ [long("gene")]: `G${String(i)}`, [long("sample")]: "S", [long("z")]: i }));
        const tree = { dataPath: "tree.csv", parent: long("gene"), child: long("sample"), height: long("z") };
        let characters = 0;

        const drawn = await drawFigure(
            { type: "heatmap", dataPath: "a.csv", x: long("sample"), y: long("gene"), value: long("z"), trees: { y: tree } },
            undefined,
            {
                readTable: () => Promise.resolve(ok({ hash: "", size: 0, columns: Object.keys(rows[0] ?? {}), rows, totalRows: rows.length, note: undefined })),
                draw: (figure) => {
                    // The serializer of Bun writes a repeated key one time, and the one of Node writes each. JSON writes each under both.
                    characters = JSON.stringify(figure).length;
                    return Promise.resolve(err("the test needs no picture"));
                },
                signal: undefined,
            },
        );

        expect(drawn._unsafeUnwrapErr()).toBe("the test needs no picture");
        expect(characters).toBeLessThan(200_000);
    });
});

describe("a large figure stays in the size limits", () => {
    it("scenario: A volcano plot of a whole transcriptome", async () => {
        await writeFile(join(root, "genes.csv"), csvOf(contrastRows(15_000)));

        const card = await cardOf({ type: "volcano", dataPath: "genes.csv", x: "log2_fold_change", y: "padj", label: "gene" });

        expect(card.markup).toContain('<image width="');
        expect(card.figure?.type).toBe("volcano");
        const series = seriesOf(card.figure?.option ?? {});
        expect(series.map(({ name }) => name)).toEqual(["Down (6,167)", "Up (6,166)", "Below a threshold (2,667)", "Point names"]);
        expect(optionArray(series[3] ?? {}, "data")).toHaveLength(10);
        expect(JSON.stringify(card).length).toBeLessThanOrEqual(TOOL_OUTPUT_KEEP_MAX);
    });

    it("a picture that fits in no form gives a reason", async () => {
        const rows = heatmapRows(4, 4);
        const draw = createDrawFigure();
        const drawn = await drawFigure({ ...HEATMAP, dataPath: "a.csv" }, undefined, {
            readTable: () => Promise.resolve(ok({ hash: "", size: 0, columns: ["gene", "sample", "z"], rows, totalRows: rows.length, note: undefined })),
            draw: (figure, signal) => draw({ ...figure, limits: { ...figure.limits, markupBytes: 1_000 } }, signal),
            signal: undefined,
        });

        expect(drawn._unsafeUnwrapErr()).toBe("the picture of the figure is too large for the chat; plot fewer rows");
    });

    it.each([
        ["scenario: A heatmap of 100 genes and 100 samples", 100, true],
        ["scenario: A heatmap of 200 genes and 100 samples", 200, false],
    ])("%s", async (_name, genes, interactive) => {
        await writeFile(join(root, "large.csv"), csvOf(heatmapRows(genes, 100)));

        const card = await cardOf({ ...HEATMAP, dataPath: "large.csv" });

        expect(card.markup.slice(card.markup.indexOf(">") + 1)).toStartWith(GROUND);
        expect(card.markup.split('href="data:image/png;base64,')).toHaveLength(2);
        expect(card.markup.split("href=")).toHaveLength(2);
        expect(Buffer.byteLength(card.markup)).toBeLessThanOrEqual(1_048_576);
        expect(JSON.stringify(card).length).toBeLessThanOrEqual(TOOL_OUTPUT_KEEP_MAX);
        expect(card.figure !== undefined).toBe(interactive);
    });
});
