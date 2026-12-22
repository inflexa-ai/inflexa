import { describe, expect, it } from "bun:test";
import { z } from "zod";

import type { Block, ReportDocument } from "../../contracts/report-blocks.js";
import type { ArtifactTableReference } from "../../contracts/report-reference.js";
import { ReportViewSchema, type ReportView } from "../../contracts/report-view.js";
import { parseJsonAs } from "../../lib/parse-json.js";
import { buildReportView, DEFAULT_VIEW_OPTS, VIEW_TABLE_ROW_LIMIT, type ViewInput, type ViewOpts } from "../build-view.js";
import { plottedPoints } from "../chart-export.js";
import { SCATTER_CROWD_ROWS } from "../design.js";
import { FIXTURE_DOCUMENT, FIXTURE_VALUES, readFixtureFigure } from "../fixture.js";
import type { RenderValue, RenderValues } from "../types.js";

const TABLE: ArtifactTableReference = { kind: "artifact-table", run: "r1", path: "runs/r1/de/results.csv", hash: "sha256:aa" };

const FIXTURE: ViewInput = { document: FIXTURE_DOCUMENT, values: FIXTURE_VALUES, readFigure: readFixtureFigure };

function documentOf(...blocks: Block[]): ReportDocument {
    return { title: "T", sections: [{ kind: "section", id: "s1", title: "S", blocks }] };
}

function inputOf(blocks: Block[], values: RenderValues, rest: Partial<ViewInput> = {}): ViewInput {
    return { document: documentOf(...blocks), values, readFigure: () => Promise.resolve({ outcome: "unreadable", detail: "no figure" }), ...rest };
}

async function viewOf(input: ViewInput, opts?: ViewOpts): Promise<ReportView> {
    return (await buildReportView(input, opts))._unsafeUnwrap();
}

function figureOf(id: string): Block {
    return { kind: "figure", id, binding: { kind: "artifact-file", run: "r1", path: `${id}.png`, hash: "sha256:ff" } };
}

/** A build with a small byte limit. */
const limited = (byteLimit: number): ViewOpts => ({ ...DEFAULT_VIEW_OPTS, byteLimit });

describe("the report view", () => {
    it("survives JSON for a document with each block kind", async () => {
        const view = await viewOf(FIXTURE);
        const parsed = parseJsonAs(JSON.stringify(view), ReportViewSchema);
        expect(parsed).toEqual(view);
        expect(new Set(Object.values(parsed.values).map((value) => value.type))).toEqual(new Set(["metric", "table", "chart", "figure"]));
    });

    it("gives equal JSON for two builds", async () => {
        expect(JSON.stringify(await viewOf(FIXTURE))).toBe(JSON.stringify(await viewOf(FIXTURE)));
    });

    it("prints a metric one time, with the digits that the text hides", async () => {
        const block: Block = { kind: "metric", id: "m", label: "p-value", value: { ...TABLE, kind: "artifact-value", locator: { column: "p", row: 0 } } };
        const view = await viewOf(inputOf([block], { m: { type: "scalar", value: 0.0000381 } }));
        expect(view.values.m).toEqual({ type: "metric", text: "3.8e-5", full: "0.0000381" });
    });

    it("keeps raw cells in column order, and reads an absent cell and an inherited name as null", async () => {
        const block: Block = { kind: "table", id: "constructor", binding: { ...TABLE, columnLabels: { padj: "FDR" } } };
        const rows: Array<Record<string, string | number>> = [{ gene_name: "CA9", padj: 0 }, { gene_name: "TP53", padj: 1e-9 }, { gene_name: "VEGFA" }];
        const table: RenderValue = { type: "table", rows, columns: ["gene_name", "padj", "toString"] };
        const view = await viewOf(inputOf([block], { ["constructor"]: table }));
        expect(view.values["constructor"]).toEqual({
            type: "table",
            columns: [
                { name: "gene_name", label: "gene name", kind: "compact-scientific", filter: "text" },
                { name: "padj", label: "FDR", kind: "scientific", filter: "number", bound: 1e-9 },
                { name: "toString", label: "toString", kind: "compact-scientific", filter: "text" },
            ],
            rows: [
                ["CA9", 0, null],
                ["TP53", 1e-9, null],
                ["VEGFA", null, null],
            ],
            total: 3,
        });
    });

    it("cuts a long table and states the rows of the artifact", async () => {
        const block: Block = { kind: "table", id: "t", binding: TABLE };
        const rows = Array.from({ length: VIEW_TABLE_ROW_LIMIT + 5000 }, (_, n) => ({ n }));
        const value = (await viewOf(inputOf([block], { t: { type: "table", rows } }))).values.t;
        if (value?.type !== "table") throw new Error("no table");
        expect([value.rows.length, value.rows[0], value.total]).toEqual([VIEW_TABLE_ROW_LIMIT, [0], VIEW_TABLE_ROW_LIMIT + 5000]);
    });

    it("thins a dense cloud and keeps the range of each axis", async () => {
        const block: Block = { kind: "chart", id: "c", chartType: "scatter", encoding: { x: "x", y: "y" }, binding: TABLE };
        const rows = Array.from({ length: 60_000 }, (_, n) => ({ x: Math.sin(n) * 5, y: Math.cos(n * 1.7) * 9 }));
        const value = (await viewOf(inputOf([block], { c: { type: "table", rows } }))).values.c;
        if (value?.type !== "chart") throw new Error("no chart");
        const points = pointsOf(value.option);
        expect(points.length).toBeLessThan(rows.length);
        expect(points.length).toBe(plottedPoints(value.option));
        expect(points.length).toBeGreaterThan(SCATTER_CROWD_ROWS);
        for (const axis of [0, 1] as const) {
            const full = rows.map((row) => (axis === 0 ? row.x : row.y));
            const kept = points.map((point) => point[axis]);
            expect([Math.min(...kept), Math.max(...kept)]).toEqual([full.reduce((a, b) => Math.min(a, b)), full.reduce((a, b) => Math.max(a, b))]);
        }
    });

    it("numbers a shared reference one time, and states the script of a derived table", async () => {
        const derived: ArtifactTableReference = { ...TABLE, path: "report-sessions/t/derived/top.csv", hash: "sha256:dd" };
        const claim: Block = {
            kind: "claim",
            id: "c1",
            content: { prose: "It rises." },
            bindings: [TABLE, { kind: "citation", idKind: "pmid", id: "1", raw: "Ref" }],
        };
        const blocks: Block[] = [{ kind: "table", id: "t1", binding: derived }, claim, { kind: "table", id: "t2", binding: TABLE }];
        const table: RenderValue = { type: "table", rows: [{ a: 1 }] };
        const view = await viewOf(
            inputOf(
                blocks,
                { t1: table, t2: table },
                {
                    citationRecords: { "pmid:1": { citation: "Doe 2020" } },
                    derivations: [{ outputPath: derived.path, script: "print(1)", scriptHash: "sha256:ee", sources: [{ path: TABLE.path, hash: TABLE.hash }] }],
                },
            ),
        );
        expect({ ...view.markers }).toEqual({ t1: [1], c1: [2, 3], t2: [2] });
        expect(view.sources[0]?.derivation).toEqual({ script: "print(1)", scriptHash: "sha256:ee", sources: [{ path: TABLE.path, hash: TABLE.hash }] });
        expect(view.sources[1]).toEqual({ reference: TABLE });
        expect({ ...view.citations }).toEqual({ "pmid:1": { citation: "Doe 2020" } });
    });

    it("names the script of a derived table and the step of a file of a run, where the evidence holds the name", async () => {
        const file = (path: string) => ({ ...TABLE, path });
        const paths = [
            "report-sessions/t/derived/top.csv",
            "runs/r1/T1S1/output/de.csv",
            "runs/r1/T1S9/output/x.csv",
            "runs/__proto__/T1S1/y.csv",
            "data/z.csv",
        ];
        const blocks = paths.map((path, index): Block => ({ kind: "table", id: `t${String(index)}`, binding: file(path) }));
        const view = await viewOf(
            inputOf(blocks, Object.fromEntries(blocks.map(({ id }) => [id, { type: "table" as const, rows: [{ a: 1 }] }])), {
                stepNames: { r1: { T1S1: "Differential expression" } },
                derivations: [{ outputPath: paths[0] ?? "", script: "return 1", scriptName: "Top 20 genes by padj", scriptHash: "sha256:ee", sources: [] }],
            }),
        );
        expect(view.sources.map(({ step, derivation }) => [step, derivation?.scriptName])).toEqual([
            [undefined, "Top 20 genes by padj"],
            [{ id: "T1S1", name: "Differential expression" }, undefined],
            [undefined, undefined],
            [undefined, undefined],
            [undefined, undefined],
        ]);
    });

    it("names each block with no value or a wrong value", async () => {
        const blocks: Block[] = [
            { kind: "table", id: "t", binding: TABLE },
            { kind: "metric", id: "m", label: "n", value: { ...TABLE, kind: "artifact-value", locator: { column: "p", row: 0 } } },
        ];
        const problems = (await buildReportView(inputOf(blocks, { m: { type: "table", rows: [] } })))._unsafeUnwrapErr();
        expect(problems.map(({ blockId, kind }) => [blockId, kind])).toEqual([
            ["t", "missing-value"],
            ["m", "wrong-shape"],
        ]);
    });

    it("refuses a view past its limit, names the largest blocks, and reads no byte of a figure past the room", async () => {
        const sizes: Record<string, number> = { small: 300, large: 3_000 };
        const readBytes: string[] = [];
        const input = inputOf(
            [figureOf("small"), figureOf("large")],
            { small: { type: "file", path: "small.png" }, large: { type: "file", path: "large.png" } },
            {
                readFigure: ({ blockId }, maxBytes) => {
                    const bytes = sizes[blockId] ?? 0;
                    if (bytes > maxBytes) return Promise.resolve({ outcome: "too-large", bytes });
                    readBytes.push(blockId);
                    return Promise.resolve({ outcome: "read", mediaType: "image/png", bytes: new Uint8Array(bytes) });
                },
            },
        );
        const problems = (await buildReportView(input, limited(3_500)))._unsafeUnwrapErr();
        expect(problems.map(({ blockId, kind }) => [blockId, kind])).toEqual([
            ["large", "view-too-large"],
            ["small", "view-too-large"],
        ]);
        expect(readBytes).toEqual(["small"]);
        // The base64 text of 3,000 bytes is 4,000 characters, thus a limit between the two sizes refuses it.
        expect((await buildReportView(input, limited(6_000))).isOk()).toBe(true);
    });

    it("refuses a report whose prose alone passes the limit, and counts each byte of the view", async () => {
        const input = inputOf([{ kind: "text", id: "long", content: { prose: "x".repeat(5_000) } }], {});
        const bytes = Buffer.byteLength(JSON.stringify(await viewOf(input)));
        expect((await buildReportView(input, limited(bytes))).isOk()).toBe(true);
        const problems = (await buildReportView(input, limited(bytes - 1)))._unsafeUnwrapErr();
        expect(problems.map(({ blockId, kind }) => [blockId, kind])).toEqual([["long", "view-too-large"]]);
    });

    it("stops at the limit, thus no later figure is read", async () => {
        const read: string[] = [];
        const input = inputOf(
            [figureOf("first"), figureOf("second"), figureOf("third")],
            { first: { type: "file", path: "1.png" }, second: { type: "file", path: "2.png" }, third: { type: "file", path: "3.png" } },
            {
                readFigure: ({ blockId }, maxBytes) => {
                    read.push(blockId);
                    return Promise.resolve(
                        maxBytes < 3_000 ? { outcome: "too-large", bytes: 3_000 } : { outcome: "read", mediaType: "image/png", bytes: new Uint8Array(3_000) },
                    );
                },
            },
        );
        const problems = (await buildReportView(input, limited(6_000)))._unsafeUnwrapErr();
        expect(read).toEqual(["first", "second"]);
        expect(problems.every(({ kind }) => kind === "view-too-large")).toBe(true);
        expect(
            problems
                .map(({ blockId }) => blockId)
                .slice(0, 2)
                .sort(),
        ).toEqual(["first", "second"]);
    });

    it("counts the bytes of a figure entry exactly", async () => {
        const input = inputOf(
            [figureOf("a-figure")],
            { "a-figure": { type: "file", path: "a.png" } },
            { readFigure: () => Promise.resolve({ outcome: "read", mediaType: "image/png", bytes: new Uint8Array(30) }) },
        );
        const bytes = Buffer.byteLength(JSON.stringify(await viewOf(input)));
        expect((await buildReportView(input, limited(bytes))).isOk()).toBe(true);
        expect((await buildReportView(input, limited(bytes - 1))).isErr()).toBe(true);
    });
});

function pointsOf(option: Record<string, unknown>): Array<[number, number]> {
    const pair = z.tuple([z.number(), z.number()]);
    const { series } = z
        .object({ series: z.array(z.object({ data: z.array(z.union([pair, z.object({ value: pair }).transform((item) => item.value)])) })) })
        .parse(option);
    return series.flatMap(({ data }) => data);
}

describe("a block id that names a member of each object", () => {
    it.each(["__proto__", "constructor", "toString"])("keeps the value and the markers of the block %s through JSON and the schema", async (id) => {
        const block: Block = { kind: "table", id, binding: TABLE };
        const values: RenderValues = Object.fromEntries([[id, { type: "table", rows: [{ a: 1 }] }]]);
        const parsed = parseJsonAs(JSON.stringify(await viewOf(inputOf([block], values))), ReportViewSchema);
        expect(Object.keys(parsed.values)).toEqual([id]);
        expect(Object.entries(parsed.markers)).toEqual([[id, [1]]]);
    });
});
