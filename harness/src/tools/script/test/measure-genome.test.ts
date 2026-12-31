import { describe, expect, test } from "bun:test";

import { err } from "neverthrow";

import { dataReaderBody } from "../../../workspace/data-reader.js";
import { readToolCallRecord } from "../../define-tool.js";
import { answersOf, ctx, depsOver, QUICK, reader, type Answer } from "../__fixtures__/data-reader.js";
// The answers of the reader about a public exome (HG00096 of the 1000 Genomes Project) and about public variants (HG001 of Genome in a Bottle).
import answers from "../__fixtures__/data-reader-answers.json" with { type: "json" };
import { createMeasureGenomeTool } from "../measure-genome.js";

const BAM = "runs/r1/s1/output/exome.bam";
const VCF = "runs/r1/s1/output/calls.vcf.gz";
const EXON = "chr17:7,579,839-7,579,940";

async function measure(
    answer: Answer,
    input: { readonly path: string } & Record<string, unknown>,
    files: readonly string[] = [input.path, `${input.path}.bai`],
) {
    const { ask, asked } = reader(answer);
    const tool = createMeasureGenomeTool(depsOver(ask, Object.fromEntries(files.map((path) => [path, `v-${path.slice(-3)}`]))), QUICK);
    return { asked, answer: await tool.execute(tool.inputSchema.parse(input), ctx()) };
}

describe("measure_genome", () => {
    test("the coverage of an exon, with the parts that have too few reads (scenario: An exon)", async () => {
        const { answer, asked } = await measure(answersOf(answers.exome), { path: BAM, places: [EXON, "17:1000-2000"], minMappingQuality: 20 });
        const value = answer._unsafeUnwrap();
        expect(value).toMatchObject({
            path: BAM,
            version: "v-bam",
            exact: true,
            index: `${BAM}.bai`,
            assembly: "GRCh37 (hg19)",
            samples: ["HG00096"],
            variants: null,
        });
        expect(value.coverage).toMatchObject({ enoughDepth: 20, minMappingQuality: 20 });
        expect(value.coverage?.places[0]).toMatchObject({
            place: "17:7,579,839-7,579,940",
            bases: 102,
            reads: 31,
            median: 20,
            shareWithRead: 1,
            shareEnough: 67 / 102,
            gaps: ["17:7,579,839-7,579,855", "17:7,579,866-7,579,870", "17:7,579,928-7,579,940"],
            nothing: undefined,
        });
        // The name of the caller becomes the one of the file, and both ends stay in the place.
        expect(asked.at(-1)?.read).toEqual({
            kind: "coverage",
            places: [
                { sequence: "17", from: 7_579_839, to: 7_579_940 },
                { sequence: "17", from: 1_000, to: 2_000 },
            ],
            quality: 20,
            depth: 20,
        });
        expect(asked.at(-1)?.files.map(({ path }) => path)).toEqual([BAM, `${BAM}.bai`]);
        expect(readToolCallRecord(value)).toEqual({
            reads: [
                { path: BAM, hash: "version:v-bam", size: 10, read: { version: "v-bam", size: 10 } },
                { path: `${BAM}.bai`, hash: "version:v-bai", size: 10, read: { version: "v-bai", size: 10 } },
            ],
        });
    });

    test("a place with no read says why, and names the assembly of the file (scenario: A place with no read)", async () => {
        const { answer } = await measure(answersOf(answers.exome), { path: BAM, places: [EXON, "17:1000-2000"] });
        const nothing = answer._unsafeUnwrap().coverage?.places[1]?.nothing;
        expect(nothing).toContain("GRCh37");
        const [exon, empty] = answers.exome.coverage.places;
        const refused = { ...answers.exome, coverage: { places: [exon, { ...empty, lowQuality: 12 }] } };
        const low = await measure(answersOf(refused), { path: BAM, places: [EXON, "17:1000-2000"], minMappingQuality: 60 });
        expect(low.answer._unsafeUnwrap().coverage?.places[1]?.nothing).toContain("12 are below `minMappingQuality`");
    });

    test("a file whose head names no sequence takes both forms of a name (scenario: A file with no lengths)", async () => {
        const facts = { ...answers.variants.facts, sequences: [{ name: "17", length: null }] };
        const { answer, asked } = await measure(answersOf({ ...answers.variants, facts }), { path: VCF, places: ["chr17:1-10", "17:20-30"] }, [VCF]);
        expect(answer.isOk()).toBe(true);
        expect(asked.at(-1)?.read).toMatchObject({
            places: [
                { sequence: "17", from: 1, to: 10 },
                { sequence: "17", from: 20, to: 30 },
            ],
        });
    });

    test("the variants at a gene, and a place with none (scenarios: The variants at a gene, A place with no variant)", async () => {
        const input = { path: VCF, places: ["chr17:7,668,402-7,687,550", "17:7675994-7676000"], listed: 2 };
        const { answer, asked } = await measure(answersOf(answers.variants), input, [VCF, `${VCF}.tbi`]);
        const value = answer._unsafeUnwrap();
        expect(value).toMatchObject({ index: `${VCF}.tbi`, assembly: "GRCh38 (hg38)", coverage: null });
        expect(value.variants?.places).toMatchObject([{ variants: 14, snvs: 10, indels: 4, nothing: undefined }, { variants: 0 }]);
        expect(value.variants?.places[1]?.nothing).toContain("does not say that the place was sequenced");
        expect(value.variants?.listed).toMatchObject([
            {
                places: ["chr17:7,668,402-7,687,550"],
                position: 7_671_457,
                ref: "C",
                alts: ["T"],
                samples: { HG001: { genotype: "0/1", alleleDepths: [206, 155] } },
            },
            { position: 7_671_461 },
        ]);
        expect(value.variants?.isListWhole).toBe(false);
        // The limit of the request is the count of the listed variants, and the reader gets no field that it does not know.
        const read = asked.at(-1)?.read;
        if (read === undefined) throw new Error("no read");
        expect(dataReaderBody("g", read)).toBe(
            JSON.stringify({
                grant: "g",
                limit: 2,
                read: {
                    kind: "variants",
                    places: [
                        { sequence: "chr17", from: 7_668_402, to: 7_687_550 },
                        { sequence: "chr17", from: 7_675_994, to: 7_676_000 },
                    ],
                    samples: [],
                },
            }),
        );
    });

    test("only a path gives the assembly and the names, with one read (scenario: Only a path)", async () => {
        const { answer, asked } = await measure(answersOf(answers.exome), { path: BAM });
        expect(answer._unsafeUnwrap()).toMatchObject({ assembly: "GRCh37 (hg19)", sequenceCount: 4, coverage: null, variants: null });
        expect(asked.map(({ read }) => read.kind)).toEqual(["facts"]);
    });

    test("a place that the file does not have is refused with the reason (scenario: A place of another assembly)", async () => {
        const errorOf = async (place: string): Promise<string> =>
            (await measure(answersOf(answers.exome), { path: BAM, places: [place] })).answer._unsafeUnwrapErr().error;
        expect(await errorOf("17:1-90,000,000")).toContain("81,195,210 bases; the place can be of another assembly");
        expect(await errorOf("chr99:1-10")).toContain('no sequence "chr99"; its sequences are "1", "17"');
        expect(await errorOf("17:20-10")).toContain("from its first base to its last one");
        expect(await errorOf("chrX")).toContain("at most 10,000,000");
    });

    test("a mitochondrial place has each of its names, and one base is a place", async () => {
        const { asked } = await measure(answersOf(answers.exome), { path: BAM, places: ["chrM:100"] });
        expect(asked.at(-1)?.read).toMatchObject({ places: [{ sequence: "MT", from: 100, to: 100 }] });
    });

    test("a name with a colon is the name of a sequence", async () => {
        const facts = { ...answers.exome.facts, sequences: [{ name: "HLA-A*01:01", length: 3_503 }] };
        const { asked } = await measure(answersOf({ ...answers.exome, facts }), { path: BAM, places: ["HLA-A*01:01", "HLA-A*01:01:5-9"] });
        const sequence = "HLA-A*01:01";
        expect(asked.at(-1)?.read).toMatchObject({
            places: [
                { sequence, from: 1, to: 3_503 },
                { sequence, from: 5, to: 9 },
            ],
        });
    });

    test("a large file with no index names what is missing (scenario: A file with no index)", async () => {
        const large: Answer = (question) => (question.read.kind === "facts" ? answersOf(answers.exome)(question) : err({ type: "too_large" }));
        const { answer, asked } = await measure(large, { path: BAM, places: [EXON] }, [BAM]);
        expect(answer._unsafeUnwrapErr().error).toContain("no index beside it");
        expect(asked.at(-1)?.files).toHaveLength(1);
        const indexed = await measure(large, { path: BAM, places: [EXON] });
        expect(indexed.answer._unsafeUnwrapErr().error).toContain("ask for shorter places");
    });

    test("an index with the name of the file in place of its ending is found", async () => {
        const beside = BAM.replace(".bam", ".bai");
        const { answer } = await measure(answersOf(answers.exome), { path: BAM }, [BAM, beside]);
        expect(answer._unsafeUnwrap().index).toBe(beside);
    });

    test("an unknown sample and another kind of file are refused", async () => {
        const sample = await measure(answersOf(answers.variants), { path: VCF, places: ["17:1-10"], samples: ["HG002"] }, [VCF]);
        expect(sample.answer._unsafeUnwrapErr().error).toContain('no sample "HG002"; its samples are "HG001"');
        const cells = await measure(answersOf({ facts: { viewer: "cells" } }), { path: BAM, places: [EXON] });
        expect(cells.answer._unsafeUnwrapErr().error).toContain("no reads and no variants");
    });
});
