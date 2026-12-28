import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Pool } from "pg";
import { z } from "zod";

import { withSchema } from "../../../__tests__/setup/postgres.js";
import { makeSession } from "../../../providers/__fixtures__/session.js";
import { createToolOutputStore } from "../../../state/tool-outputs.js";
import { parseUnknownRecord } from "../../../lib/unknown-containers.js";
import { diskReads, refusingReadAccess } from "../../../workspace/__fixtures__/read-access.js";
import { createWorkspaceFilesystem } from "../../../workspace/filesystem.js";
import { EMPTY_PROJECT_VIEW } from "../../../workspace/project-view.js";
import { TOOL_OUTPUT_KEEP_MAX } from "../../../loop/tool-output.js";
import { resolveReportAssetFromInstallation } from "../../../report-render/asset-lookup.js";
import { PICTURE_FONT_ASSETS, PICTURE_WASM_ASSET, type ResolveReportAsset } from "../../../report-render/assets.js";
import { createDrawCard } from "../../../report-render/picture.js";
import { chartPageSize } from "../../../report-render/design.js";
import { makeFakeWorkspaceFs } from "../../../agents/sandbox/__fixtures__/deps.js";
import { EMPTY_TOOL_OUTPUT_STORE } from "../../__fixtures__/tool-outputs.js";
import { makeToolContext } from "../../__fixtures__/tool-context.js";
import { readToolResultImages } from "../../define-tool.js";
import { PICTURE_ROW_LIMIT } from "../chart-table.js";
import { createDrawChartTool, type DrawChartInput, type DrawChartResult } from "../draw-chart.js";
import { createShowUserTool } from "../show-user.js";

const PNG_SIGNATURE = "89504e470d0a1a0a";

const BARS = { xAxis: { type: "category", data: ["up", "down"] }, yAxis: { type: "value" }, series: [{ type: "bar", data: [412, 198] }] };
const BY_COLUMN = { xAxis: { type: "category" }, yAxis: { type: "value" }, series: [{ type: "bar", encode: { x: "gene", y: "lfc" } }] };

describe("the input schemas", () => {
    const drawChart = createDrawChartTool({
        workspaceFs: makeFakeWorkspaceFs(),
        toolOutputStore: EMPTY_TOOL_OUTPUT_STORE,
        resolveAsset: resolveReportAssetFromInstallation,
    });
    const showUser = createShowUserTool({ toolOutputStore: EMPTY_TOOL_OUTPUT_STORE, readAccess: refusingReadAccess });

    it.each([drawChart, showUser])(
        "$id carries no $ref and no $defs, because the recursive json schema does not reach every model backend",
        ({ inputSchema }) => {
            const text = JSON.stringify(z.toJSONSchema(inputSchema));
            expect(text).not.toContain("$ref");
            expect(text).not.toContain("$defs");
        },
    );

    it("draw_chart reads the spec as an object", () => {
        expect(drawChart.inputSchema.safeParse({ spec: { series: [] } }).success).toBe(true);
        expect(drawChart.inputSchema.safeParse({ spec: "not an object" }).success).toBe(false);
    });
});

describe("draw_chart and show_user", () => {
    let pool: Pool;
    let drop: () => Promise<void>;
    let root: string;

    beforeAll(async () => {
        ({ pool, drop } = await withSchema("draw_chart"));
        root = await mkdtemp(join(tmpdir(), "draw-chart-"));
        await writeFile(join(root, "de.csv"), "gene,lfc\nISG15,4.2\nMYC,-1.3\n");
    });

    afterAll(async () => {
        await drop();
        await rm(root, { recursive: true, force: true });
    });

    /** A turn of one analysis in its own process: each has its own tools over the one database. */
    function turn(analysisId = "analysis-a", resolveAsset: ResolveReportAsset = resolveReportAssetFromInstallation) {
        const { ctx: base, emitted } = makeToolContext();
        const ctx = { ...base, session: makeSession({ scope: { kind: "analysis", analysisId, projectId: "p1", threadId: "t1" } }) };
        const toolOutputStore = createToolOutputStore(pool);
        const workspaceFs = createWorkspaceFilesystem(
            diskReads({ resolveWorkspaceRoot: () => Promise.resolve(root), resolveProjectView: () => Promise.resolve(EMPTY_PROJECT_VIEW) }),
        );
        const drawChart = createDrawChartTool({ workspaceFs, toolOutputStore, resolveAsset });
        const showUser = createShowUserTool({ toolOutputStore, readAccess: workspaceFs.readAccess });
        return {
            emitted,
            inputSchema: drawChart.inputSchema,
            draw: async (chart: DrawChartInput) => (await drawChart.execute(chart, ctx))._unsafeUnwrap(),
            show: async (chartId: string | undefined, title?: string) => (await showUser.execute({ kind: "echart", chartId, title }, ctx))._unsafeUnwrap(),
        };
    }

    async function keptCharts(analysisId: string): Promise<number | null> {
        return (await pool.query("SELECT 1 FROM cortex_tool_outputs WHERE analysis_id = $1", [analysisId])).rowCount;
    }

    function drawn(result: DrawChartResult): Extract<DrawChartResult, { outcome: "drawn" }> {
        if (result.outcome !== "drawn") throw new Error(`the chart did not draw: ${result.reason}`);
        return result;
    }

    function refusalOf(result: DrawChartResult): string {
        if (result.outcome !== "refused") throw new Error("the chart drew");
        return result.reason;
    }

    function pngOf(result: DrawChartResult): Buffer {
        const [image, ...rest] = readToolResultImages(result);
        if (image === undefined || rest.length > 0) throw new Error("expected one picture");
        expect(image.mediaType).toBe("image/png");
        return Buffer.from(image.base64, "base64");
    }

    function cardOf(emitted: readonly unknown[]) {
        expect(emitted).toHaveLength(1);
        const event = parseUnknownRecord(emitted[0]);
        expect(event?.type).toBe("data-presentation");
        const data = parseUnknownRecord(event?.data);
        const content = parseUnknownRecord(data?.content);
        return { title: data?.title, content, spec: parseUnknownRecord(content?.spec) };
    }

    it("scenario: A chart draws", async () => {
        const { draw, emitted } = turn();
        const result = await draw({ title: "Genes", spec: BARS });
        expect(pngOf(result).subarray(0, 8).toString("hex")).toBe(PNG_SIGNATURE);
        expect(drawn(result).chartId).toStartWith("chart_");
        expect(emitted).toEqual([]);
    });

    it("scenario: A chart that does not draw", async () => {
        const result = await turn().draw({ spec: { xAxis: { type: "category" }, series: [{ type: "bar", data: [1] }] } });
        expect(refusalOf(result)).toContain("the chart runtime refused the option");
    });

    it("scenario: The look and the card have one option", async () => {
        const inTurn = turn();
        const names = Array.from({ length: 24 }, (_, i) => `gene-${String(i)}`);
        const spec = {
            title: { text: "dup" },
            xAxis: { type: "category", data: names },
            yAxis: { type: "value" },
            series: [{ type: "bar", data: names.map((_, i) => i) }],
        };
        const result = await inTurn.draw({ title: "Top Variable Genes", spec });
        await inTurn.show(drawn(result).chartId);

        const card = cardOf(inTurn.emitted).spec ?? {};
        expect(card.xAxis).toEqual({ type: "category", data: names, axisLabel: { interval: 0, rotate: 90 } });
        expect(parseUnknownRecord(card.grid)?.bottom).toBe("25%");
        expect(card.toolbox).toEqual({ right: 0, top: 0, feature: { saveAsImage: { type: "png", name: "top-variable-genes" } } });
        const ofCard = (await createDrawCard(resolveReportAssetFromInstallation)(card, chartPageSize(320)))._unsafeUnwrap();
        expect(pngOf(result).equals(ofCard)).toBe(true);
    });

    it.each([
        ["a spec", { spec: BARS }],
        ["a view", { view: { kind: "table", source: { path: "de.csv" }, chart: { type: "bar", x: "gene", y: "lfc" } } }],
    ])("draws %s with the files of the host, and with no other file", async (_name, chart) => {
        const asked: string[] = [];
        const resolveAsset = (specifier: string): string => {
            asked.push(specifier);
            return resolveReportAssetFromInstallation(specifier);
        };
        const { draw, inputSchema } = turn("analysis-a", resolveAsset);

        drawn(await draw(inputSchema.parse(chart)));
        expect(asked).toEqual([PICTURE_WASM_ASSET, ...PICTURE_FONT_ASSETS].map(({ specifier }) => specifier));
    });

    it("scenario: Names that overlap in the card overlap in the picture", async () => {
        const { draw } = turn();
        const names = Array.from({ length: 10 }, (_, i) => `a long name of a gene set ${String(i)}`);
        const spec = (rotate?: number) => ({
            xAxis: { type: "category", data: names, axisLabel: { rotate } },
            yAxis: { type: "value" },
            series: [{ type: "bar", data: names.map((_, i) => i) }],
        });
        const authored = pngOf(await draw({ spec: spec() }));
        expect(authored.equals(pngOf(await draw({ spec: spec(0) })))).toBe(true);
        expect(authored.equals(pngOf(await draw({ spec: spec(45) })))).toBe(false);
    });

    it("a chart over the limit of a kept text gives a reason and no chart id", async () => {
        const chartOf = (length: number) => {
            const chart = (note: string) => ({ spec: { ...BARS, note } });
            return chart("x".repeat(length - JSON.stringify(chart("")).length));
        };
        const { draw } = turn("analysis-limit");
        expect(refusalOf(await draw(chartOf(TOOL_OUTPUT_KEEP_MAX + 1)))).toContain(`over the limit of ${String(TOOL_OUTPUT_KEEP_MAX)}`);
        expect(await keptCharts("analysis-limit")).toBe(0);
        drawn(await draw(chartOf(TOOL_OUTPUT_KEEP_MAX)));
        expect(await keptCharts("analysis-limit")).toBe(1);
    });

    it("scenario: A draw that passes the memory of its worker", async () => {
        const source = Array.from({ length: 5_000 }, (_, i) => [i, i % 97]);
        const spec = { dataset: { source }, xAxis: {}, yAxis: {}, series: Array.from({ length: 1_000 }, () => ({ type: "scatter" })) };
        const { draw } = turn("analysis-memory");
        expect(refusalOf(await draw({ spec }))).toBe("the picture did not draw (out of memory); plot fewer points");
        expect(await keptCharts("analysis-memory")).toBe(0);
        expect(drawn(await draw({ spec: BARS })).chartId).toStartWith("chart_");
    });

    it("two rows whose members have another order are two charts, because the order gives the columns", async () => {
        const { draw } = turn();
        const chart = (row: Record<string, unknown>) => ({
            spec: { dataset: { source: [row] }, xAxis: { type: "category" }, yAxis: {}, series: [{ type: "bar" }] },
        });
        const first = await draw(chart({ gene: "A", up: 1, down: 5 }));
        const second = await draw(chart({ gene: "A", down: 5, up: 1 }));
        expect(pngOf(first).equals(pngOf(second))).toBe(false);
        expect(drawn(first).chartId).not.toBe(drawn(second).chartId);
    });

    it("scenario: The agent shows the drawn chart, in another process", async () => {
        const { chartId } = drawn(await turn().draw({ title: "Genes", spec: { ...BARS, title: { text: "dup" } } }));
        const later = turn();
        expect(await later.show(chartId, "another title")).toHaveProperty("id");
        const card = cardOf(later.emitted);
        expect(card.title).toBe("Genes");
        expect(card.spec?.title).toBeUndefined();
        expect(card.spec?.legend).toEqual({ show: false });
        expect(card.spec?.series).toEqual(BARS.series);
    });

    it("scenario: An unknown chart: no id, an id that nothing drew, a chart of another analysis, and the text of another tool", async () => {
        const { chartId } = drawn(await turn("analysis-b").draw({ title: "Other", spec: BARS }));
        (
            await createToolOutputStore(pool).put({
                analysisId: "analysis-a",
                ref: "to_1",
                toolName: "read_file",
                toolCallId: "c",
                content: "{}",
                totalLength: 2,
            })
        )._unsafeUnwrap();
        const { show, emitted } = turn();
        for (const id of [undefined, "", "chart_none", chartId, "to_1"]) {
            expect(await show(id)).toEqual({ shown: false, reason: "chart_not_drawn" });
        }
        expect(emitted).toEqual([]);
    });

    it("scenario: A chart of a CSV file", async () => {
        const inTurn = turn();
        const fromFile = await inTurn.draw({ spec: BY_COLUMN, dataPath: "de.csv" });
        const inline = await inTurn.draw({
            spec: {
                ...BY_COLUMN,
                dataset: {
                    source: [
                        ["gene", "lfc"],
                        ["ISG15", 4.2],
                        ["MYC", -1.3],
                    ],
                },
            },
        });
        expect(pngOf(fromFile).equals(pngOf(inline))).toBe(true);

        await writeFile(join(root, "other.csv"), "gene,lfc\nISG15,4.2\nMYC,-1.3\n");
        expect(drawn(await inTurn.draw({ spec: BY_COLUMN, dataPath: "other.csv" })).chartId).not.toBe(drawn(fromFile).chartId);

        await inTurn.show(drawn(fromFile).chartId);
        const { content, spec } = cardOf(inTurn.emitted);
        expect(content?.dataPath).toBe("de.csv");
        expect(spec?.dataset).toBeUndefined();
    });

    it("a file with more rows than the picture takes gives a note", async () => {
        const rows = Array.from({ length: PICTURE_ROW_LIMIT + 1 }, (_, i) => `G${String(i)},${String(i % 7)}`);
        await writeFile(join(root, "long.csv"), ["gene,lfc", ...rows].join("\n"));
        const spec = { xAxis: { type: "value" }, yAxis: { type: "value" }, series: [{ type: "scatter", encode: { x: "lfc", y: "lfc" } }] };
        const { note } = drawn(await turn().draw({ spec, dataPath: "long.csv" }));
        expect(note).toBe("The picture shows the first 20000 of 20001 rows.");
    });

    it.each([
        ["none.csv", "none.csv does not exist"],
        ["../outside.csv", "is not an analysis-rooted path"],
        ["/analysis-b/de.csv", "is not an analysis-rooted path"],
        ["de.parquet", "is not a CSV file"],
    ])("scenario: A file that does not exist: %s", async (dataPath, reason) => {
        const result = await turn().draw({ spec: BY_COLUMN, dataPath });
        expect(refusalOf(result)).toContain(reason);
        expect(readToolResultImages(result)).toEqual([]);
    });

    describe("scenario: A wrong column name", () => {
        const wrong = { ...BY_COLUMN, series: [{ type: "bar", encode: { x: "gene", y: "log2fc", tooltip: ["gene", "padj"] } }] };
        const missingColumns = { missing: ["log2fc", "padj"], columns: ["gene", "lfc"] };

        it.each([
            ["a data file", { spec: wrong, dataPath: "de.csv" }],
            [
                "a header row",
                {
                    spec: {
                        ...wrong,
                        dataset: {
                            source: [
                                ["gene", "lfc"],
                                ["ISG15", 4.2],
                            ],
                        },
                    },
                },
            ],
            ["row objects", { spec: { ...wrong, dataset: { source: [{ gene: "ISG15", lfc: 4.2 }] } } }],
            [
                "a series with null rows",
                { spec: { ...wrong, series: [{ ...wrong.series[0], data: null }], dataset: { source: { gene: ["ISG15"], lfc: [4.2] } } } },
            ],
            ["columns", { spec: { ...wrong, dataset: { source: { gene: ["ISG15"], lfc: [4.2] } } } }],
            ["dimensions", { spec: { ...wrong, dataset: { dimensions: ["gene", { name: "lfc" }], source: [["ISG15", 4.2]] } } }],
        ] satisfies [string, DrawChartInput][])("of %s", async (_name, chart) => {
            const result = drawn(await turn().draw(chart));
            expect(result.missingColumns).toEqual(missingColumns);
            expect(pngOf(result).length).toBeGreaterThan(0);
        });

        it("rows with no header have no names", async () => {
            const row = ["ISG15", 4.2];
            for (const dataset of [{ sourceHeader: false, source: [row] }, { sourceHeader: 0, source: [row] }, { source: [row, row] }]) {
                expect(drawn(await turn().draw({ spec: { ...BY_COLUMN, dataset } })).missingColumns).toEqual({ missing: ["gene", "lfc"], columns: [] });
            }
        });

        it("a transform, a second dataset, a series by row, and a correct name give nothing", async () => {
            const source = [
                ["gene", "lfc"],
                ["ISG15", 4.2],
            ];
            for (const spec of [
                { ...wrong, dataset: [{ source }, { transform: { type: "sort", config: { dimension: "lfc", order: "asc" } } }] },
                { ...wrong, dataset: [{ source }, { source }] },
                { ...wrong, series: [{ ...wrong.series[0], seriesLayoutBy: "row" }], dataset: { source } },
                { ...BY_COLUMN, dataset: { source } },
            ]) {
                expect(drawn(await turn().draw({ spec })).missingColumns).toBeUndefined();
            }
        });
    });
});
