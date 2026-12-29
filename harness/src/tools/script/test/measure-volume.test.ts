import { describe, expect, test } from "bun:test";

import { err, ok } from "neverthrow";

import { MAX_LIST_PAGE } from "../../../workspace/host-files.js";
import { readToolCallRecord } from "../../define-tool.js";
import { answersOf, ctx, depsOver, QUICK, reader, type Answer } from "../__fixtures__/data-reader.js";
// The answers of the reader about a public CT with the segmentation of its tumor (RIDER Lung CT).
import answers from "../__fixtures__/data-reader-answers.json" with { type: "json" };
import { createMeasureVolumeTool } from "../measure-volume.js";

const FOLDER = "runs/r1/s1/output/ct";
const SLICES = ["1.dcm", "2.dcm", "3.dcm"].map((name) => `${FOLDER}/${name}`);
const MASK = "runs/r1/s1/output/tumor.dcm";
const NIFTI = "runs/r1/s1/output/brain.nii.gz";
const FILES = Object.fromEntries([...SLICES, MASK, NIFTI, `${FOLDER}/notes.txt`].map((path) => [path, "1"]));
const { volume, volumeFacts } = answers.scan;
const region: { readonly plane: "axial"; readonly corners: [number, number, number][]; readonly through: null } = {
    plane: "axial",
    corners: [
        [0, 0, 5],
        [9, 0, 5],
        [0, 9, 5],
    ],
    through: null,
};

async function measure(answer: Answer, input: Record<string, unknown>, files: Readonly<Record<string, string>> = FILES) {
    const { ask, asked } = reader(answer);
    const tool = createMeasureVolumeTool(depsOver(ask, files), QUICK);
    const question = tool.inputSchema.parse(input);
    const outcome = await tool.execute(question, ctx());
    const told = outcome.match(
        (value) => tool.describeResult?.(question, value),
        () => undefined,
    );
    return { asked, answer: outcome, told };
}

describe("measure_volume", () => {
    test("a lesion of a series in its mask (scenario: A lesion with a mask)", async () => {
        const { answer, asked, told } = await measure(answersOf({ volume }), { path: FOLDER, mask: MASK });
        const value = answer._unsafeUnwrap();
        expect(value).toMatchObject({
            path: FOLDER,
            exact: true,
            size: [512, 512, 236],
            unit: "HU",
            mask: { path: MASK, version: "1", isSameGrid: true },
            found: 1,
            nothing: undefined,
        });
        const [part] = value.parts;
        expect(part).toMatchObject({ label: 1, name: "Segmentation", voxels: 108_766, median: 35, min: -1013, max: 633, pieces: 1 });
        expect(part?.volumeMm3).toBeCloseTo(45_134.4, 1);
        expect(part?.boxMm).toEqual({ rightLeft: 47.822276, backFront: 51.85548, feetHead: 50 });
        // Each slice goes to the reader, and the mask is the last file.
        expect(asked.map(({ files }) => files.map(({ path }) => path))).toEqual([[...SLICES, MASK]]);
        expect(asked[0]?.read).toEqual({ kind: "volume", mask: true, shape: null, by: "label", labels: [] });
        expect(told).toBe("1 part");
        expect(readToolCallRecord(value)).toMatchObject({ reads: [...SLICES, MASK].map((path) => ({ path, hash: "version:1" })) });
    });

    test("the version of a series changes with each slice (scenario: The version of a series)", async () => {
        const versionOf = async (files: Readonly<Record<string, string>>): Promise<string> =>
            (await measure(answersOf({ volume: volumeFacts }), { path: FOLDER }, files)).answer._unsafeUnwrap().version;
        const before = await versionOf(FILES);
        expect(await versionOf(FILES)).toBe(before);
        expect(await versionOf({ ...FILES, [`${FOLDER}/2.dcm`]: "2" })).not.toBe(before);
    });

    test("a mask in the folder of the series is no slice", async () => {
        const inside = `${FOLDER}/seg.dcm`;
        const { asked } = await measure(answersOf({ volume }), { path: FOLDER, mask: inside }, { ...FILES, [inside]: "1" });
        expect(asked[0]?.files.map(({ path }) => path)).toEqual([...SLICES, inside]);
    });

    test("a drawn region goes to the reader without its name and its kind (scenario: A drawn region)", async () => {
        const { answer, asked } = await measure(answersOf({ volume }), {
            path: NIFTI,
            region: { kind: "volume", ...region, saved: { id: "r1", name: "Lesion" } },
        });
        expect(answer._unsafeUnwrap()).toMatchObject({ path: NIFTI, version: "1", mask: null, parts: [{ label: null }] });
        expect(asked[0]?.read).toEqual({ kind: "volume", mask: false, shape: region, by: "label", labels: [] });
    });

    test("only a path gives what the scan is (scenario: Only a path of a scan)", async () => {
        const { answer } = await measure(answersOf({ volume: volumeFacts }), { path: FOLDER });
        expect(answer._unsafeUnwrap()).toMatchObject({ size: [512, 512, 236], unit: "HU", mask: null, found: null, parts: [], nothing: undefined });
    });

    test("nothing in the mask, and a mask beside the scan, each say why (scenario: Nothing in the mask)", async () => {
        const none = { ...volume, found: 0, parts: [] };
        const nothingOf = async (input: Record<string, unknown>): Promise<string | undefined> =>
            (await measure(answersOf({ volume: none }), { path: FOLDER, ...input })).answer._unsafeUnwrap().nothing;
        expect(await nothingOf({ mask: MASK })).toContain("nothing was marked");
        expect(await nothingOf({ mask: MASK, labels: [7] })).toContain("none of the asked labels");
        expect(await nothingOf({ region })).toContain("no voxel of the scan");
        const beside = { ...volume, parts: volume.parts.map((part) => ({ ...part, measured: 0, mean: null })) };
        const { answer } = await measure(answersOf({ volume: beside }), { path: FOLDER, mask: MASK });
        expect(answer._unsafeUnwrap().parts[0]?.nothing).toContain("another scan");
    });

    test("one slice of a series names the folder in place of an answer (scenario: One slice of a series)", async () => {
        const slice: Answer = () => ok({ ...volumeFacts, size: [512, 512, 1] });
        const { answer } = await measure(slice, { path: SLICES[0], region });
        expect(answer._unsafeUnwrapErr().error).toContain(`give the folder of the series, /analysis-001/${FOLDER}`);
        expect((await measure(slice, { path: NIFTI })).answer.isOk()).toBe(true);

        // The other slices are not in the first page of the folder.
        const notes = Array.from({ length: MAX_LIST_PAGE }, (_, at) => `many/0-${at}.txt`);
        const paged: Record<string, string> = {};
        for (const path of ["many/0-.dcm", ...notes, "many/9.dcm"]) paged[path] = "1";
        const late = await measure(slice, { path: "many/0-.dcm" }, paged);
        expect(late.answer._unsafeUnwrapErr().error).toContain("give the folder of the series, /analysis-001/many");
    });

    test("the refusals before a read (scenarios: A folder with no slice, Too many slices, An absent mask)", async () => {
        const errorOf = async (input: Record<string, unknown>, files = FILES): Promise<unknown> => {
            const { answer, asked } = await measure(answersOf({ volume }), input, files);
            return [answer._unsafeUnwrapErr().error, asked.length];
        };
        const many = Object.fromEntries(Array.from({ length: 1_000 }, (_, at) => [`many/${at}.dcm`, "1"]));
        expect(await errorOf({ path: "many", mask: MASK }, { ...many, [MASK]: "1" })).toEqual([
            expect.stringContaining("1000 slices, and one call takes at most 999"),
            0,
        ]);
        expect(await errorOf({ path: "runs/r1" })).toEqual([expect.stringContaining("no DICOM slices"), 0]);
        expect(await errorOf({ path: FOLDER, mask: "none.nii" })).toEqual([expect.stringContaining("the mask: no file is there"), 0]);
        expect(await errorOf({ path: "none.nii" })).toEqual([expect.stringContaining("no file is there"), 0]);
        expect(await errorOf({ path: FOLDER, mask: MASK, region })).toEqual([expect.stringContaining("and not both"), 0]);
    });

    test("a file that is no volume says so (scenario: Another kind of file)", async () => {
        const { answer } = await measure(() => err({ type: "not_found" }), { path: NIFTI, region });
        expect(answer._unsafeUnwrapErr().error).toContain("the file is no volume");
    });
});
