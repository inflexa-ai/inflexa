import { describe, expect, test } from "bun:test";

import { answersOf, ctx, depsOver, QUICK, reader, type Answer } from "../__fixtures__/data-reader.js";
// The answers of the reader about a small public run of an Orbitrap and about a public contact map of yeast with bins of 10,000 bases.
import answers from "../__fixtures__/data-reader-answers.json" with { type: "json" };
import { createMeasureSignalTool } from "../measure-signal.js";

const PATH = "runs/r1/s1/output/run.raw";
const PAIRS = [
    { x: "chrIV:1-500,000", y: "IV:1-500,000" },
    { x: "chrI", y: "chrII:100,000-200,000" },
];
const PEAKS = [{ mz: 810.41, ppm: 50 }, { mz: 524.26 }];

async function measure(answer: Answer, input: Record<string, unknown> = {}) {
    const { ask, asked } = reader(answer);
    const tool = createMeasureSignalTool(depsOver(ask, { [PATH]: "v1" }), QUICK);
    const question = tool.inputSchema.parse({ path: PATH, ...input });
    const outcome = await tool.execute(question, ctx());
    const told = outcome.match(
        (value) => tool.describeResult?.(question, value),
        () => undefined,
    );
    return { asked, answer: outcome, told };
}

describe("measure_signal over a run", () => {
    test("an ion over the run, with the range that it took (scenario: An ion over the run)", async () => {
        const { answer, asked } = await measure(answersOf(answers.run), { peaks: PEAKS, windows: 2, minutes: { from: 0, to: 30 } });
        const { run, map, version } = answer._unsafeUnwrap();
        expect({ map, version, scans: run?.scans, profile: run?.isProfile }).toEqual({ map: null, version: "v1", scans: 14, profile: true });
        const [peak] = run?.peaks ?? [];
        expect(peak).toMatchObject({ mz: 810.41, ppm: 50, scans: 7, highest: { scan: 29 }, nothing: undefined });
        expect(peak?.from).toBeCloseTo(810.3695, 4);
        expect(peak?.to).toBeCloseTo(810.4505, 4);
        // The file counts in seconds, and the tool in minutes, on both ways.
        expect(peak?.highest?.minute).toBeCloseTo(0.2855, 4);
        expect(asked.at(-1)?.read).toMatchObject({ kind: "trace", level: 1, time: [0, 1800], precursor: null, windows: 2 });
    });

    test("a range with no peak names the nearest one and its distance (scenario: An ion with no signal)", async () => {
        const { answer } = await measure(answersOf(answers.run), { peaks: PEAKS, windows: 2 });
        const peak = answer._unsafeUnwrap().run?.peaks[1];
        expect(peak).toMatchObject({ ppm: 10, scans: 0, highest: null });
        expect(peak?.nothing).toContain("524.2787, 36 ppm away");
    });

    test("no scan in the asked part says how many there are (scenario: No scan)", async () => {
        const empty = { ...answers.run.trace, scans: 0, ranges: [], loudest: null };
        const nothingOf = async (levelScans: number): Promise<string | undefined> =>
            (await measure(answersOf({ ...answers.run, trace: { ...empty, levelScans } }), { level: 2 })).answer._unsafeUnwrap().run?.nothing;
        expect(await nothingOf(0)).toBe("The run has no scan of level 2.");
        expect(await nothingOf(34)).toContain("34 scans of level 2, and none of them");
    });
});

describe("measure_signal over a contact map", () => {
    test("the contacts between places, in whole bins (scenario: The contacts between two places)", async () => {
        const { answer, asked, told } = await measure(answersOf(answers.map), { pairs: PAIRS });
        const { run, map } = answer._unsafeUnwrap();
        expect(told).toBe("2 pairs of places");
        expect(run).toBeNull();
        expect(map).toMatchObject({ binSize: 10_000, binSizes: [10_000] });
        expect(map?.pairs).toMatchObject([
            {
                x: "chrIV:1-500,000",
                y: "chrIV:1-500,000",
                bins: 1_275,
                contacts: 3_281_917,
                highest: { x: "chrIV:430,001-440,000", y: "chrIV:430,001-440,000" },
            },
            { x: "chrI:1-230,221", y: "chrII:90,001-200,000", contacts: 16_449, highest: { x: "chrI:180,001-190,000", y: "chrII:190,001-200,000" } },
        ]);
        expect(asked.at(-1)?.read).toEqual({
            kind: "pairs",
            resolution: 0,
            parts: [
                { x: [147, 197], y: [147, 197] },
                { x: [9, 33], y: [42, 53] },
            ],
        });
    });

    test("only a path gives the sequences and the sizes of the bins", async () => {
        const { answer, told } = await measure(answersOf(answers.map));
        const { map } = answer._unsafeUnwrap();
        expect(map).toMatchObject({ binSize: null, binSizes: [10_000], pairs: [] });
        expect(told).toBe(`${String(map?.sequenceCount)} sequences`);
    });

    test("the smallest bins that fit, and the refusal of others (scenario: The size of the bins)", async () => {
        const resolutions = [100, 1_000, 10_000].map((size) => ({ size, bins: 1, balanced: true }));
        const answer = answersOf({ facts: { ...answers.map.facts, resolutions }, pairs: { parts: [answers.map.pairs.parts[0]] } });
        const pairs = PAIRS.slice(0, 1);
        const fits = await measure(answer, { pairs });
        expect(fits.answer._unsafeUnwrap().map?.binSize).toBe(1_000);
        const errorOf = async (binSize: number): Promise<string> => (await measure(answer, { pairs, binSize })).answer._unsafeUnwrapErr().error;
        expect(await errorOf(100)).toContain("more than 1,000,000 pairs of bins");
        expect(await errorOf(500)).toContain("no bins of 500 bases; it has 100, 1000, 10000");
    });

    test("places with no contact say why (scenario: Places with no contact)", async () => {
        const [part] = answers.map.pairs.parts;
        const none = { ...part, filled: 0, sum: 0, highest: null, balanced: null };
        const { answer } = await measure(answersOf({ ...answers.map, pairs: { parts: [none] } }), { pairs: PAIRS.slice(0, 1) });
        expect(answer._unsafeUnwrap().map?.pairs[0]).toMatchObject({ contacts: 0, highest: null, balanced: null });
        expect(answer._unsafeUnwrap().map?.pairs[0]?.nothing).toContain("no contact between these places");
    });

    test("a question of the other kind, and another file, are refused (scenario: A question of the other kind)", async () => {
        const errorOf = async (facts: unknown, input: Record<string, unknown>): Promise<string> =>
            (await measure(answersOf({ facts }), input)).answer._unsafeUnwrapErr().error;
        expect(await errorOf(answers.map.facts, { peaks: PEAKS })).toContain("ask for `pairs`");
        expect(await errorOf(answers.run.facts, { pairs: PAIRS })).toContain("ask for `peaks`");
        expect(await errorOf({ viewer: "tiles" }, {})).toContain("no run of a mass spectrometer and no contact map");
    });
});
