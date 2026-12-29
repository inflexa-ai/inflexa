import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";

import { z } from "zod";

import { FileViewSchema } from "../../contracts/view.js";
import { AlterationsSchema } from "../../tools/display/ask-alterations.js";
import type { Alterations } from "../alterations.js";
// The answers of the data reader about the same tables. The tests of the reader check them too.
import shared from "../__fixtures__/alterations.json" with { type: "json" };
import { deriveView } from "../derive-view.js";
import { viewTable, type ChartView } from "../view-rows.js";

const MAF = readFileSync(new URL("../__fixtures__/tcga-laml.maf", import.meta.url), "utf8");
const questions = z
    .array(
        z.object({
            text: z.string().nullable(),
            read: z.object({ sample: z.string(), gene: z.string(), value: z.string(), genes: z.array(z.string()).nullable(), tracks: z.array(z.string()) }),
            answer: AlterationsSchema,
        }),
    )
    .parse(shared);

function tableOf(text: string): ReturnType<typeof viewTable> {
    const [header = "", ...lines] = text.split("\n").filter((line) => line !== "" && !line.startsWith("#"));
    const names = header.split("\t");
    return viewTable(
        names,
        lines.map((line) => Object.fromEntries(line.split("\t").map((cell, at) => [names[at] ?? "", cell]))),
        false,
    );
}

function oncoprint(chart: object): ChartView {
    const view = FileViewSchema.parse({ kind: "table", source: { path: "/a/cohort.maf" }, chart: { type: "oncoprint", ...chart } });
    if (view.kind !== "table" || view.chart === null) throw new Error("the test needs a chart");
    return { ...view, chart: view.chart };
}

describe("an oncoprint from the counts of the data reader", () => {
    const drawn = (view: ChartView, tables: Parameters<typeof deriveView>[1]) => deriveView(view, tables)._unsafeUnwrap();

    it("scenario: One picture for a small and a large table", () => {
        for (const { text, read, answer } of questions) {
            // The harness never asks for fewer genes than it can draw, thus the genes of such an answer are named here.
            const isCut = answer.genes.length < answer.geneCount;
            const view = oncoprint({
                x: read.sample,
                y: read.gene,
                value: read.value,
                tracks: read.tracks.length === 0 ? undefined : read.tracks,
                genes: read.genes ?? (isCut ? answer.genes.map(({ name }) => name ?? "No group") : undefined),
            });
            const small = drawn(view, { table: tableOf(text ?? MAF), trees: {} });
            const large = drawn(view, { alterations: answer });

            expect(large.option).toEqual(small.option);
            expect(large.facts).toEqual(small.facts);
        }
    });

    it("scenario: The most altered genes of a large table", () => {
        const [samples, genes] = [100, 70];
        const name = (at: number): string => `G${String(at).padStart(2, "0")}`;
        // Two genes each have the same count of altered samples, thus their names decide.
        const has = (gene: number, sample: number): boolean => sample <= gene / 2;
        const rows = Array.from({ length: samples }, (_, sample) => Array.from({ length: genes }, (_, gene) => ({ sample, gene })))
            .flat()
            .filter(({ sample, gene }) => gene === 0 || has(gene, sample));
        const table = viewTable(
            ["s", "g", "c"],
            rows.map(({ sample, gene }) => ({ s: `S${String(sample)}`, g: name(gene), c: has(gene, sample) ? "Silent" : "" })),
            true,
        );
        const ranked = Array.from({ length: genes }, (_, gene) => ({ gene, samples: Math.floor(gene / 2) + 1 }))
            .sort((a, b) => b.samples - a.samples || a.gene - b.gene)
            .slice(0, 60);
        const alterations: Alterations = {
            rows: rows.length,
            matching: rows.length,
            geneCount: genes,
            genes: ranked.map(({ gene, samples }) => ({ name: name(gene), samples })),
            samples: Array.from({ length: samples }, (_, sample) => `S${String(sample)}`),
            classes: ["Silent"],
            cells: ranked.flatMap(({ gene }, place) =>
                Array.from({ length: samples }, (_, sample) => sample)
                    .filter((sample) => has(gene, sample))
                    .map((sample): [number, number, number] => [place, sample, 0]),
            ),
            counts: Array.from({ length: samples }, (_, sample): [number, number, number] => [
                sample,
                0,
                Array.from({ length: genes }, (_, gene) => gene).filter((gene) => has(gene, sample)).length,
            ]).filter(([, , count]) => count > 0),
            tracks: [],
        };
        const view = oncoprint({ x: "s", y: "g", value: "c" });

        const large = drawn(view, { alterations });

        expect(large.facts.cut).toBe("the 30 most altered of 70 genes");
        expect(large.option).toEqual(drawn(view, { table, trees: {} }).option);
    });

    it("of many samples has the same genes from both, when they tie with the gene that has no name", () => {
        // 40,000 samples leave room for two genes, and three have one altered sample each.
        const samples = Array.from({ length: 40_000 }, (_, at) => `S${String(at)}`);
        const genes = [undefined, "TP53", "KIT"];
        const table = viewTable(
            ["s", "g", "c"],
            samples.map((s, at) => {
                const row = { s, c: at < genes.length ? "Silent" : "" };
                const g = genes[at];
                return g === undefined ? row : { ...row, g };
            }),
            true,
        );
        const alterations: Alterations = {
            rows: samples.length,
            matching: samples.length,
            geneCount: 3,
            genes: ["KIT", "TP53", null].map((name) => ({ name, samples: 1 })),
            samples,
            classes: ["Silent"],
            cells: [
                [0, 2, 0],
                [1, 1, 0],
                [2, 0, 0],
            ],
            counts: [0, 1, 2].map((sample): [number, number, number] => [sample, 0, 1]),
            tracks: [],
        };
        const view = oncoprint({ x: "s", y: "g", value: "c" });

        const large = drawn(view, { alterations });

        expect(large.facts.cut).toBe("the 2 most altered of 3 genes");
        expect(large.option).toEqual(drawn(view, { table, trees: {} }).option);
    });

    it.each([
        ["a place outside of its list", { cells: [[0, 9_999, 0]] }],
        ["a pair with no class", { cells: [[0, 0]] }],
        ["a pair with more classes than an answer has", { genes: [{ name: "FLT3", samples: 1 }], cells: [Array.from({ length: 53 }, () => 0)] }],
        ["more rows that pass than rows", { rows: 233 }],
        ["a gene with more altered samples than samples", { genes: [{ name: "FLT3", samples: 9_999 }], cells: [] }],
        ["a track with a value too few", { tracks: [["a"]] }],
        ["too many genes", { genes: Array.from({ length: 61 }, (_, at) => ({ name: `G${String(at)}`, samples: 0 })) }],
        ["too many classes", { classes: Array.from({ length: 51 }, (_, at) => `C${String(at)}`) }],
        ["too many samples", { samples: Array.from({ length: 100_001 }, (_, at) => `S${String(at)}`) }],
        ["a gene two times", { genes: [0, 1].map(() => ({ name: "FLT3", samples: 0 })), cells: [] }],
        ["a sample two times", { samples: ["S0", "S0"], genes: [], cells: [], counts: [] }],
        ["a class two times", { classes: ["Silent", "Silent"], genes: [], cells: [], counts: [] }],
        ["a share that its cells do not give", { genes: [{ name: "FLT3", samples: 2 }], cells: [[0, 0, 0]] }],
        [
            "a pair two times",
            {
                genes: [{ name: "FLT3", samples: 2 }],
                cells: [
                    [0, 0, 0],
                    [0, 0, 1],
                ],
            },
        ],
        ["more altered rows than rows that pass", { counts: [[0, 0, 235]] }],
    ])("an answer with %s is no answer", (_name, wrong) => {
        const [first] = questions;
        expect(AlterationsSchema.safeParse(first?.answer).success).toBe(true);
        expect(AlterationsSchema.safeParse({ ...first?.answer, ...wrong }).success).toBe(false);
    });

    it("a broken answer gives one error, not one for each of its entries", () => {
        const [first] = questions;
        const many = Array.from({ length: 10_000 }, () => "no cell");
        const { error } = AlterationsSchema.safeParse({ ...first?.answer, cells: many, counts: many });
        expect(error?.issues.length).toBeLessThanOrEqual(2);
    });
});
