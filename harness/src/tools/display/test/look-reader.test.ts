/** `look` at a file that the data reader opens. The reader is a stand-in that answers with the bytes of its contract. */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, realpath, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ModelMessage } from "ai";
import { err, ok, okAsync, ResultAsync, type Result } from "neverthrow";

import { within } from "../../../lib/async-utils.js";
import { resolveReportAssetFromInstallation } from "../../../report-render/asset-lookup.js";
import { createDrawSvg } from "../../../report-render/picture.js";
import type { Querier } from "../../../state/db.js";
import type { DataReaderFault, DataReaderQuestion, DataReaderRead } from "../../../workspace/data-reader.js";
import type { FindOutcome } from "../../../workspace/read-access.js";
import { readsOf } from "../../__fixtures__/reads.js";
import { makeToolContext } from "../../__fixtures__/tool-context.js";
import { readToolResultImages } from "../../define-tool.js";
import { QUICK, reader, type Answer } from "../../script/__fixtures__/data-reader.js";
import { messageWith, NO_REGIONS, projectFiles, writeFiles } from "../__fixtures__/open-view.js";
import { createLookTool, type LookOutput } from "../look.js";
import { createShowTool } from "../show.js";

let root: string;
let png: Uint8Array<ArrayBuffer>;

beforeAll(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), "look-reader-")));
    png = await pngOf(1_024);
    await writeFiles(root, {
        "own/stain.ome.tif": "II*",
        "own/ct.nii.gz": "gz",
        "own/ct/IM1.dcm": "DICM",
        "own/ct/IM2.dcm": "DICM",
        "own/ct/notes.txt": "a note",
        "own/study.h5ad": "HDF",
        "own/sets.gmt": "A\tdescription\tG1\tG2\nB\tdescription\tG2\n",
        "own/counts.csv": "sample,count\nA,2\nB,3\n",
        "own/reads.fq": "@read\nAC\n+\nII\n",
        "own/abundance.biom": "{}",
        "own/filtered/barcodes.tsv.gz": "gz",
        "own/filtered/genes.tsv": "a gene",
        "own/filtered/matrix.mtx.gz": "gz",
        "own/figure.png": "PNG",
        "own/slides/S01.svs": "II*",
        "own/slides/S01_label.tif": "II*",
        "own/slides/S01-Macro.png": "PNG",
        "own/slides/barcode.ome.tif": "II*",
        "own/slides/S01_label-2.tif": "II*",
        "own/slides/label-free.ome.tif": "II*",
        "own/slides/labels.ome.tif": "II*",
        "own/slides/overview.ome.tif": "II*",
        "own/figures/label.ome.tif": "II*",
    });
});
afterAll(() => rm(root, { recursive: true, force: true }));

async function pngOf(widthPx: number, rows = 3): Promise<Uint8Array<ArrayBuffer>> {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="4" height="${String(rows)}"><rect width="4" height="${String(rows)}" fill="#ff0000"/></svg>`;
    return new Uint8Array((await createDrawSvg(resolveReportAssetFromInstallation)(new TextEncoder().encode(svg), widthPx))._unsafeUnwrap());
}

type Values = Uint8Array | Int8Array | Float32Array | Float64Array;
const typeOf = (values: Values): string =>
    values instanceof Uint8Array ? "u1" : values instanceof Int8Array ? "i1" : values instanceof Float32Array ? "f4" : "f8";

/** The binary form of the contract, in a buffer where the bytes do not start at 0. */
function bytesOf(header: object, arrays: Readonly<Record<string, Values>>): object {
    const told = Object.entries(arrays).map(([name, values]) => ({ name, type: typeOf(values), length: values.length }));
    const text = new TextEncoder().encode(JSON.stringify({ ...header, arrays: told }));
    const parts: Uint8Array[] = [new Uint8Array(new Uint32Array([text.length]).buffer), text];
    let size = 4 + text.length;
    for (const values of Object.values(arrays)) {
        const bytes = new Uint8Array(values.buffer, values.byteOffset, values.byteLength);
        parts.push(new Uint8Array(-size & 7), bytes);
        size += (-size & 7) + bytes.length;
    }
    const whole = new Uint8Array(size + 1);
    whole.set(Buffer.concat(parts), 1);
    // A host can give a Buffer, and its `slice` shares the memory.
    return { type: "application/octet-stream", bytes: Buffer.from(whole.buffer, 1, size) };
}

const channels = (...names: string[]) => ({ kind: "channels", type: "u2", channels: names.map((name) => ({ name, range: null })) });
const imageFacts = (pixels: object, more: object = {}) => ({
    viewer: "tiles",
    images: [{ name: "scan", kind: "image", levels: [{ width: 5_000, height: 4_000 }], tileSize: 512, micrometers: 0.5, planes: 5, times: 3, pixels, ...more }],
});
const pictureOf = (ranges: number[][], given: Uint8Array = png) =>
    bytesOf({ width: 1_024, height: 768, box: { x: [0, 5_000], y: [0, 4_000] }, pixel: 5, ranges }, { png: given });

/** The read of a file that the data reader opened. Its bytes never reach the host, thus the read has no digest. */
const fileRead = (path: string, size: number) => ({ path, read: { size } });

/** An answer for each kind of a read. */
const answers =
    (each: Readonly<Partial<Record<DataReaderRead["kind"], (read: DataReaderRead) => unknown>>>): Answer =>
    ({ read }) => {
        const answer = each[read.kind];
        return answer === undefined ? err({ type: "not_found" }) : ok(answer(read));
    };

function reasonOf(result: LookOutput): string {
    if (result.outcome !== "refused") throw new Error("the look gave a picture");
    return result.reason;
}

async function look(
    view: object,
    answer: Answer | undefined,
    {
        messages = messageWith(),
        files = projectFiles(root),
        hasReader = true,
        pool = NO_REGIONS,
    }: { messages?: readonly ModelMessage[]; files?: ReturnType<typeof projectFiles>; hasReader?: boolean; pool?: Querier } = {},
) {
    const { ask, asked } = reader(answer ?? (() => err({ type: "unsupported" })));
    const tool = createLookTool({
        pool,
        workspaceFs: files,
        resolveAsset: resolveReportAssetFromInstallation,
        askDataReader: hasReader ? ask : undefined,
        readerOpts: QUICK,
    });
    const { ctx, emitted } = makeToolContext();
    const outcome = await tool.execute(tool.inputSchema.parse({ view }), { ...ctx, messages });
    const result = outcome._unsafeUnwrap();
    expect(emitted).toEqual([]);
    const [picture] = readToolResultImages(result);
    return {
        result,
        picture: picture && new Uint8Array(Buffer.from(picture.base64, "base64")),
        asked,
        reads: asked.map(({ read }) => read),
        files: readsOf(outcome),
    };
}

describe("look at an image with channels", () => {
    const three = imageFacts(channels("DAPI", "PanCK", "CD8"));

    it("scenario: An image as the app opens it", async () => {
        const { result, picture, reads, files } = await look(
            { kind: "image", path: "stain.ome.tif" },
            answers({
                facts: () => three,
                picture: () =>
                    pictureOf([
                        [1, 9],
                        [2, 8],
                        [3, 7],
                    ]),
            }),
        );

        expect(picture).toEqual(png);
        expect(files).toMatchObject([fileRead("stain.ome.tif", 3)]);
        expect(reads[1]).toEqual({
            kind: "picture",
            image: "scan",
            plane: 2,
            time: 0,
            box: null,
            channels: [
                { channel: 0, color: "#235efa", range: null, ground: true },
                { channel: 1, color: "#ff3534", range: null, ground: false },
                { channel: 2, color: "#29e34a", range: null, ground: false },
            ],
        });
        expect(result).toMatchObject({
            outcome: "looked",
            image: {
                image: "scan",
                width: 5_000,
                fullPixelMicrometers: 0.5,
                plane: 2,
                planes: 5,
                channels: [{ place: 0, name: "DAPI", range: [1, 9] }, {}, {}],
                otherChannels: [],
            },
            leftOut: [],
        });
    });

    // The numbers of the real reader for `S01_fluorescence.ome.tiff` of the sample project: a picture of the whole image, then of a part.
    it.each([
        ["the whole image", null, { x: [0, 1_024], y: [0, 1_024] }, 768, 0.5],
        ["a small part", { center: [256, 192], zoom: 2 }, { x: [0, 512], y: [0, 384] }, 1_024, 0.5],
        ["a file with no size", null, { x: [0, 1_024], y: [0, 1_024] }, 768, null],
    ])("scenario: The size of a pixel is the one of the file, for %s", async (_name, camera, box, width, micrometers) => {
        const drawn = await pngOf(width, width === 768 ? 4 : 3);
        const { result } = await look(
            { kind: "image", path: "stain.ome.tif", camera },
            answers({
                facts: () => imageFacts(channels("DAPI"), { levels: [{ width: 1_024, height: 1_024 }], micrometers }),
                picture: () => bytesOf({ width, height: 768, box, pixel: (box.x[1] ?? 0) / width, ranges: [[0, 30_000]] }, { png: drawn }),
            }),
        );

        expect(result).toMatchObject({ outcome: "looked", image: { width: 1_024, height: 1_024, shown: box, fullPixelMicrometers: micrometers } });
    });

    it("scenario: One stain alone, zoomed in, over the open view", async () => {
        const open = messageWith({
            kind: "image",
            source: { path: "/analysis-001/stain.ome.tif" },
            time: 2,
            ranges: [{ channel: "CD8", range: [100, 900] }],
            colors: [{ channel: "CD8", color: "#ffffff" }],
            region: { x: [0, 10], y: [0, 10] },
        });
        const { result, reads } = await look(
            { kind: "image", path: "stain.ome.tif", channels: [2], camera: { center: [2_000, 1_000], zoom: 2 } },
            answers({ facts: () => three, picture: () => pictureOf([[100, 900]]) }),
            { messages: open },
        );

        expect(reads[1]).toMatchObject({
            time: 2,
            box: { x: [1_744, 2_256], y: [808, 1_192] },
            channels: [{ channel: 2, color: "#ffffff", range: [100, 900], ground: false }],
        });
        expect(result).toMatchObject({ image: { otherChannels: [{ name: "DAPI" }, { name: "PanCK" }] }, leftOut: ["region"] });
    });

    it("scenario: A stained slide has no channels", async () => {
        const { result, reads } = await look(
            { kind: "image", path: "stain.ome.tif" },
            answers({ facts: () => imageFacts({ kind: "color" }), picture: () => pictureOf([]) }),
        );

        expect(reads[1]).toMatchObject({ channels: [] });
        expect(result).toMatchObject({ outcome: "looked", image: { channels: [] } });
    });

    it("scenario: The label of a slide", async () => {
        const { result, picture, reads } = await look({ kind: "image", path: "stain.ome.tif", image: "label image" }, answers({ facts: () => three }));

        expect(reasonOf(result)).toContain('the file has no image "label image"; its images are "scan"');
        expect(picture).toBeUndefined();
        expect(reads.map(({ kind }) => kind)).toEqual(["facts"]);
    });

    it.each([
        [{ channels: [7] }, "the image has no channel 7"],
        [{ channels: [] }, "the view shows no channel"],
        [{ camera: { center: [90_000, 10], zoom: 1 } }, "the camera shows no part of the image, which has 5000 × 4000 pixels"],
    ])("scenario: A view that the image does not have, of %j", async (members, reason) => {
        const { result, picture } = await look({ kind: "image", path: "stain.ome.tif", ...members }, answers({ facts: () => three }));

        expect(reasonOf(result)).toContain(reason);
        expect(reasonOf(result)).toContain("you did not see the file, thus do not say what it shows");
        expect(picture).toBeUndefined();
    });

    const faults: readonly (readonly [DataReaderFault, string])[] = [
        [{ type: "bad_request" }, "the data reader of this installation draws no pictures yet"],
        [{ type: "unsupported" }, "the data reader does not open this form of the file"],
        [{ type: "too_large" }, "needs more memory than the data reader has"],
    ];
    it.each(faults)("scenario: A reader that does not draw, with %j", async (fault, reason) => {
        const { result } = await look({ kind: "image", path: "stain.ome.tif" }, ({ read }): Result<unknown, DataReaderFault> =>
            read.kind === "facts" ? ok(three) : err(fault),
        );

        expect(reasonOf(result)).toContain(reason);
        expect(reasonOf(result)).toContain("do not say what it shows");
    });

    it("scenario: An answer that is no picture of the contract", async () => {
        const text = new TextEncoder().encode("<html>");
        const cut = { type: "application/octet-stream", bytes: new Uint8Array(3) };
        const heavy = new Uint8Array(3_750_001);
        heavy.set(png);
        for (const answer of [
            pictureOf(
                [
                    [1, 2],
                    [1, 2],
                    [1, 2],
                ],
                text,
            ),
            pictureOf(
                [
                    [1, 2],
                    [1, 2],
                    [1, 2],
                ],
                await pngOf(1_400),
            ),
            pictureOf(
                [
                    [1, 2],
                    [1, 2],
                    [1, 2],
                ],
                heavy,
            ),
            cut,
            { a: 1 },
        ]) {
            const { result, picture } = await look({ kind: "image", path: "stain.ome.tif" }, answers({ facts: () => three, picture: () => answer }));
            expect(reasonOf(result)).toContain("The data reader gave an answer that does not fit the question");
            expect(picture).toBeUndefined();
        }
    });

    it("scenario: The person loses the right to a file while the reader draws", async () => {
        const files = projectFiles(root);
        let hasRight = true;
        const readAccess: typeof files.readAccess = {
            ...files.readAccess,
            findEach: (session, paths) =>
                files.readAccess.findEach(session, paths).map((found) => (hasRight ? found : found.map(() => ({ kind: "out_of_scope" as const })))),
        };
        const { result, picture } = await look(
            { kind: "image", path: "stain.ome.tif" },
            answers({
                facts: () => three,
                picture: () => {
                    hasRight = false;
                    return pictureOf([
                        [1, 9],
                        [2, 8],
                        [3, 7],
                    ]);
                },
            }),
            { files: { ...files, readAccess } },
        );

        expect(reasonOf(result)).toContain("you cannot read each file of the call any more");
        expect(picture).toBeUndefined();
    });

    it.each([
        { kind: "image", path: "slides/S01_label.tif" },
        { kind: "image", path: "slides/S01_label-2.tif" },
        { kind: "image", path: "slides/barcode.ome.tif" },
        { kind: "file", path: "slides/S01-Macro.png" },
    ])("scenario: The photo of a slide label beside its slide, for $path", async (view) => {
        const { result, picture, asked } = await look(view, answers({ facts: () => three }));

        expect(reasonOf(result)).toContain("this looks like the photo of a slide label, and it can hold data of a patient");
        expect(picture).toBeUndefined();
        expect(asked).toEqual([]);
    });

    it("scenario: The host does not list the folder of a file with the name of such a photo", async () => {
        const files = projectFiles(root);
        const readAccess: typeof files.readAccess = { ...files.readAccess, list: () => okAsync({ kind: "out_of_scope" as const }) };
        const { result, asked } = await look({ kind: "image", path: "figures/label.ome.tif" }, answers({ facts: () => three }), {
            files: { ...files, readAccess },
        });

        expect(reasonOf(result)).toContain("this looks like the photo of a slide label");
        expect(asked).toEqual([]);
    });

    it.each(["slides/labels.ome.tif", "slides/label-free.ome.tif", "slides/overview.ome.tif", "figures/label.ome.tif"])(
        "scenario: Another name, or no slide beside it, for %s",
        async (path) => {
            const ranges = [1, 2, 3].map((low) => [low, 9]);
            const { result } = await look({ kind: "image", path }, answers({ facts: () => three, picture: () => pictureOf(ranges) }));

            expect(result.outcome).toBe("looked");
        },
    );

    it("scenario: A picture of a run needs no reader", async () => {
        const { result, asked } = await look({ kind: "image", path: "figure.png" }, undefined);

        expect(reasonOf(result)).toContain("give figure.png the kind `file`");
        expect(asked).toEqual([]);
    });
});

describe("look at a scan", () => {
    const slice = () => bytesOf({ width: 1_024, height: 768, slice: 4, slices: 9, place: [1, 2, 3], window: [-160, 240], unit: "HU" }, { png });

    it("scenario: A slice of a scan", async () => {
        const { result, picture, reads, files } = await look(
            { kind: "volume", path: "ct.nii.gz", plane: "coronal", slice: 4, window: [0, 80] },
            answers({ slice }),
        );

        expect(picture).toEqual(png);
        expect(reads).toEqual([{ kind: "slice", plane: "coronal", at: 4, window: [0, 80] }]);
        expect(files).toMatchObject([fileRead("ct.nii.gz", 2)]);
        expect(result).toMatchObject({
            slice: { plane: "coronal", slice: 4, slices: 9, place: [1, 2, 3], unit: "HU", leftOfPicture: "the right of the patient", topOfPicture: "the head" },
            leftOut: [],
        });
    });

    it("scenario: The person loses the right to one slice while the reader draws", async () => {
        const files = projectFiles(root);
        let hasRight = true;
        const readAccess: typeof files.readAccess = {
            ...files.readAccess,
            findEach: (session, paths) =>
                files.readAccess
                    .findEach(session, paths)
                    .map((found) => found.map((one, at) => (hasRight || paths[at]?.endsWith("IM2.dcm") !== true ? one : { kind: "out_of_scope" as const }))),
        };
        const {
            result,
            picture,
            files: read,
        } = await look(
            { kind: "volume", path: "ct" },
            answers({
                slice: () => {
                    hasRight = false;
                    return slice();
                },
            }),
            { files: { ...files, readAccess } },
        );

        expect(read).toEqual([]);
        expect(reasonOf(result)).toContain("you cannot read each file of the call any more");
        expect(picture).toBeUndefined();
    });

    it.each([
        ["a folder", (found: FindOutcome): FindOutcome => (found.kind === "file" ? { kind: "directory", target: found.file.target } : found)],
        ["another version", (found: FindOutcome): FindOutcome => (found.kind === "file" ? { ...found, file: { ...found.file, version: "later" } } : found)],
    ])("scenario: %s is at the path of a slice when the reader ends", async (_name, later) => {
        const files = projectFiles(root);
        let isDrawn = false;
        const readAccess: typeof files.readAccess = {
            ...files.readAccess,
            findEach: (session, paths) =>
                files.readAccess
                    .findEach(session, paths)
                    .map((found) => found.map((one, at) => (isDrawn && paths[at]?.endsWith("IM2.dcm") === true ? later(one) : one))),
        };
        const { result, picture } = await look(
            { kind: "volume", path: "ct" },
            answers({
                slice: () => {
                    isDrawn = true;
                    return slice();
                },
            }),
            { files: { ...files, readAccess } },
        );

        expect(reasonOf(result)).toContain("a file of the call changed");
        expect(picture).toBeUndefined();
    });

    it("scenario: The folder of a series gives each of its slices to the reader", async () => {
        const { reads, asked, files } = await look({ kind: "volume", path: "ct", place: [1, 2, 3] }, answers({ slice }));

        expect(reads).toEqual([{ kind: "slice", plane: "axial", at: [1, 2, 3], window: null }]);
        expect(asked[0]?.files.map(({ path }) => path).sort()).toEqual(["ct/IM1.dcm", "ct/IM2.dcm"]);
        expect([...files].sort((a, b) => a.path.localeCompare(b.path))).toMatchObject([fileRead("ct/IM1.dcm", 4), fileRead("ct/IM2.dcm", 4)]);
    });
});

describe("look at an oncoprint of a table that is too large for the host", () => {
    const chart = { type: "oncoprint", x: "sample", y: "gene", value: "class" };
    const view = { kind: "table", path: "large.maf", chart };
    const SAMPLES = 90;
    const ROWS = 170_000;
    const samples = Array.from({ length: SAMPLES }, (_, at) => `S${String(at)}`);
    /** Each sample has each gene that it can have, thus each count follows from the rows of `large.maf`. */
    const counted = {
        rows: ROWS,
        matching: ROWS,
        geneCount: 2,
        genes: [
            { name: "G0", samples: 45 },
            { name: "G1", samples: 45 },
        ],
        samples,
        classes: ["Silent"],
        cells: samples.map((_, at) => [at % 2, at, 0]).sort(([a = 0, b = 0], [c = 0, d = 0]) => a - c || b - d),
        counts: samples.map((_, at) => [at, 0, Math.ceil((ROWS - at) / SAMPLES)]),
        tracks: [],
    };
    const alterations = () => counted;

    beforeAll(async () => {
        const rows = Array.from({ length: ROWS }, (_, at) => `S${String(at % SAMPLES)}\tG${String(at % 2)}\tSilent\n`).join("");
        const text = `sample\tgene\tclass\n${rows}`;
        await writeFiles(root, {
            "own/large.maf": text,
            "own/wide.maf": `sample\tgene\tclass\tnote\nS0\tG0\tSilent\t${"a".repeat(17 * 1024 * 1024)}\n`,
            "own/large.xlsx": Buffer.alloc(17 * 1024 * 1024),
            "own/large.json": `[${Array.from({ length: ROWS }, () => '{"sample":"S0","gene":"G0","class":"Silent"}').join(",")}]`,
            "own/ragged.maf": "sample\tgene\tclass\nS0\tG0\n",
        });
    });

    it("scenario: A whole cohort of many samples", async () => {
        const filter = { kind: "set" as const, column: "class", values: ["Silent"], exclude: false };
        const { result, picture, reads } = await look({ ...view, filters: [filter] }, answers({ alterations }));

        expect(reads).toEqual([
            {
                kind: "alterations",
                table: "",
                sample: "sample",
                gene: "gene",
                value: "class",
                tracks: [],
                genes: null,
                most: 60,
                filters: [filter],
            },
        ]);
        expect(result).toMatchObject({ outcome: "looked", facts: { rows: { file: ROWS, shown: ROWS } } });
        expect(picture?.length).toBeGreaterThan(1_000);
    });

    it("the read of the whole table keeps its digest when the data reader reads the same version after it", async () => {
        const { files } = await look(view, answers({ alterations }));

        const bytes = await readFile(join(root, "own/large.maf"));
        const digest = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
        expect(files.map(({ path, read }) => [path, read?.part])).toEqual([["large.maf", { digest }]]);
    });

    it("scenario: A cohort of many bytes", async () => {
        const { result, reads } = await look({ ...view, path: "wide.maf" }, answers({ alterations }));

        expect(reads).toHaveLength(1);
        expect(result).toMatchObject({ outcome: "looked", facts: { rows: { file: ROWS } } });
    });

    it.each([
        ["a workbook", "large.xlsx"],
        ["a JSON file", "large.json"],
        ["a table that does not parse", "ragged.maf"],
        ["a file that is not there", "absent.maf"],
    ])("scenario: %s does not go to the data reader", async (_name, path) => {
        const { result, reads } = await look({ ...view, path }, answers({ alterations }));

        expect(result.outcome).toBe("refused");
        expect(reads).toEqual([]);
    });

    it("scenario: A host with no data reader", async () => {
        const { result } = await look(view, undefined, { hasReader: false });

        expect(reasonOf(result)).toContain("over the limit of 500000 cells");
        expect(reasonOf(result)).not.toContain("data reader");
    });

    it("scenario: A data reader that does not count alterations", async () => {
        const { result } = await look(view, () => err({ type: "bad_request" }));

        expect(reasonOf(result)).toContain("over the limit of 500000 cells");
        expect(reasonOf(result)).toContain("this installation has an older data reader");
        expect(reasonOf(result)).toContain("a sample has two values in a track");
    });

    it("scenario: A column that the table does not have", async () => {
        const { result } = await look({ ...view, path: "wide.maf", chart: { ...chart, tracks: ["sex"] } }, () => err({ type: "not_found" }));

        expect(reasonOf(result)).toContain('"sample", "gene", "class", "sex"');
        expect(reasonOf(result)).not.toContain("the file is not there");
    });

    it.each([
        ["other genes", { genes: ["G1", "G0"] }, counted],
        ["a gene too few", { genes: ["G0", "G1", "KIT"] }, counted],
        ["a track that nobody asked for", {}, { ...counted, tracks: [samples] }],
        ["fewer genes than it says", {}, { ...counted, geneCount: 9 }],
    ])("scenario: An answer about %s draws no picture", async (_name, asked, answer) => {
        const { result, picture } = await look({ ...view, chart: { ...chart, ...asked } }, answers({ alterations: () => answer }));

        expect(reasonOf(result)).toContain("does not fit the question");
        expect(picture).toBeUndefined();
    });

    it("scenario: Another file is at the path when the counts are drawn", async () => {
        const files = projectFiles(root);
        let isCounted = false;
        const readAccess: typeof files.readAccess = {
            ...files.readAccess,
            findEach: (session, paths) =>
                files.readAccess
                    .findEach(session, paths)
                    .map((found) => found.map((one) => (isCounted && one.kind === "file" ? { ...one, file: { ...one.file, version: "later" } } : one))),
        };
        const { result, picture } = await look(
            view,
            answers({
                alterations: () => {
                    isCounted = true;
                    return counted;
                },
            }),
            { files: { ...files, readAccess } },
        );

        expect(reasonOf(result)).toContain("a file of the call changed");
        expect(picture).toBeUndefined();
    });

    it("scenario: The person loses the right to the file while the look reads its regions", async () => {
        const files = projectFiles(root);
        let hasRight = true;
        const readAccess: typeof files.readAccess = {
            ...files.readAccess,
            fileKeysOf: (_session, paths) => okAsync(paths.map(() => ({ status: "key" as const, fileKey: "k1" }))),
            findEach: (session, paths) =>
                files.readAccess.findEach(session, paths).map((found) => found.map((one) => (hasRight ? one : { kind: "out_of_scope" as const }))),
        };
        const pool: Querier = {
            query: () => {
                hasRight = false;
                return Promise.resolve({ rows: [], rowCount: 0 });
            },
        };
        const { result, picture } = await look(view, answers({ alterations }), { files: { ...files, readAccess }, pool });

        expect(hasRight).toBe(false);
        expect(reasonOf(result)).toContain("you cannot read each file of the call any more");
        expect(picture).toBeUndefined();
    });

    it("a filter of single rows gives no picture of other rows", async () => {
        const { result, reads } = await look({ ...view, filters: [{ kind: "rows", rows: [{ row: 1, name: "S1" }] }] }, answers({ alterations }));

        expect(reasonOf(result)).toContain("no filter of single rows");
        expect(reads).toEqual([]);
    });

    it("scenario: The person gets the picture of a large cohort", async () => {
        const { ask, asked } = reader(answers({ alterations }));
        const tool = createShowTool({
            pool: { query: () => Promise.resolve({ rows: [], rowCount: 0 }) },
            workspaceFs: projectFiles(root),
            resolveAsset: resolveReportAssetFromInstallation,
            askDataReader: ask,
        });
        const { ctx, emitted } = makeToolContext();
        const outcome = await tool.execute(tool.inputSchema.parse({ views: [{ view }] }), { ...ctx, messages: messageWith() });
        const result = outcome._unsafeUnwrap();

        expect(readsOf(outcome)).toMatchObject([fileRead("large.maf", (await stat(join(root, "own/large.maf"))).size)]);
        expect(result).toMatchObject({ shown: true, views: [{ path: "large.maf", facts: { rows: { file: ROWS, shown: ROWS } } }] });
        expect(emitted).toMatchObject([{ type: "data-presentation" }]);
        expect(readToolResultImages(result)).toHaveLength(1);
        expect(asked).toHaveLength(1);
    });
});

describe("charts of named scientific tables", () => {
    const view = { kind: "table", path: "sets.gmt", chart: { type: "upset", x: "gene", group: "set" } };
    const sets = {
        name: "Sets",
        rows: 3,
        columns: [
            { name: "set", kind: "text" },
            { name: "gene", kind: "text" },
        ],
    };
    const memberships = answers({
        facts: () => ({ viewer: "table", tables: [sets] }),
        rows: (read) => {
            if (read.kind !== "rows") throw new Error("expected a row request");
            return read.from === 0
                ? {
                      from: 0,
                      count: 2,
                      columns: [
                          ["G1", "G2"],
                          ["A", "A"],
                      ],
                  }
                : { from: 2, count: 1, columns: [["G2"], ["B"]] };
        },
    });

    it("looks at the complete GMT table when the reader gives a short page", async () => {
        const { result, picture, reads } = await look(view, memberships);
        expect(result).toMatchObject({ outcome: "looked", facts: { rows: { file: 3, shown: 3 } } });
        expect(picture?.length).toBeGreaterThan(1_000);
        expect(reads).toEqual([
            { kind: "facts" },
            { kind: "rows", table: "Sets", columns: [1, 0], from: 0, count: 3 },
            { kind: "rows", table: "Sets", columns: [1, 0], from: 2, count: 1 },
        ]);
    });

    it("shows a live UpSet chart of the GMT file", async () => {
        const { ask } = reader(memberships);
        const tool = createShowTool({
            pool: NO_REGIONS,
            workspaceFs: projectFiles(root),
            resolveAsset: resolveReportAssetFromInstallation,
            askDataReader: ask,
        });
        const { ctx, emitted } = makeToolContext();
        const result = (await tool.execute(tool.inputSchema.parse({ views: [{ view }] }), { ...ctx, messages: messageWith() }))._unsafeUnwrap();
        expect(result).toMatchObject({ shown: true, views: [{ path: "sets.gmt", facts: { rows: { file: 3, shown: 3 } } }] });
        expect(emitted).toMatchObject([{ type: "data-presentation" }]);
        expect(readToolResultImages(result)).toHaveLength(1);
    });

    it("counts literal identifiers in GMT intersections", async () => {
        const { ask } = reader(
            answers({
                facts: () => ({ viewer: "table", tables: [sets] }),
                rows: () => ({
                    from: 0,
                    count: 3,
                    columns: [
                        ["G1", "NA", "NA"],
                        ["NA", "NA", "B"],
                    ],
                }),
            }),
        );
        const tool = createShowTool({
            pool: NO_REGIONS,
            workspaceFs: projectFiles(root),
            resolveAsset: resolveReportAssetFromInstallation,
            askDataReader: ask,
        });
        const { ctx, emitted } = makeToolContext();
        const result = (await tool.execute(tool.inputSchema.parse({ views: [{ view }] }), { ...ctx, messages: messageWith() }))._unsafeUnwrap();
        expect(result).toHaveProperty("shown", true);
        expect(emitted[0]).toHaveProperty("data.content.figure.option.series.0.data", [1, 1]);
        expect(emitted[0]).toHaveProperty("data.content.figure.option.series.1.data", [2, 1]);
    });

    it("draws a marker for a single FASTQ read length", async () => {
        const { emitted } = await showReadLength({ count: 400, truncated: false });
        expect(emitted[0]).toHaveProperty("data.content.figure.option.series.0.showSymbol", true);
        expect(emitted[0]).toHaveProperty("data.content.figure.option.series.0.data", [[75, 400]]);
    });

    it.each([
        [false, "Read length (400 reads)"],
        [true, "Read length (first 400 reads)"],
    ])("shows the FASTQ sample in the card title (truncated: %s)", async (truncated, title) => {
        const { emitted } = await showReadLength({ count: 400, truncated });
        expect(emitted[0]).toHaveProperty("data.title", title);
    });

    async function showReadLength(readSample: { count: number; truncated: boolean }) {
        const { ask } = reader(
            answers({
                facts: () => ({
                    viewer: "table",
                    readSample,
                    tables: [
                        {
                            name: "Read length",
                            rows: 1,
                            columns: [
                                { name: "length", kind: "integer" },
                                { name: "reads", kind: "integer" },
                            ],
                        },
                    ],
                }),
                rows: () => ({ from: 0, count: 1, columns: [[75], [400]] }),
            }),
        );
        const tool = createShowTool({
            pool: NO_REGIONS,
            workspaceFs: projectFiles(root),
            resolveAsset: resolveReportAssetFromInstallation,
            askDataReader: ask,
        });
        const { ctx, emitted } = makeToolContext();
        const view = { kind: "table", path: "reads.fq", sheet: "Read length", chart: { type: "line", x: "length", y: "reads" } };
        const result = (await tool.execute(tool.inputSchema.parse({ views: [{ view }] }), { ...ctx, messages: messageWith() }))._unsafeUnwrap();
        expect(result).toMatchObject({ shown: true, views: [{ facts: { readSample } }] });
        return { emitted };
    }

    it.each([
        [{ ...view, sheet: "Other" }, 'the file has no table "Other"; its tables are "Sets"'],
        [{ ...view, chart: { ...view.chart, x: "member" } }, 'the table lacks "member"; its columns are "set", "gene"'],
    ])("refuses an invalid chart of a GMT file that is open (%j)", async (invalid, reason) => {
        const { ask } = reader(memberships);
        const tool = createShowTool({
            pool: NO_REGIONS,
            workspaceFs: projectFiles(root),
            resolveAsset: resolveReportAssetFromInstallation,
            askDataReader: ask,
        });
        const { ctx, emitted } = makeToolContext();
        const messages = messageWith({ kind: "table", source: { path: "/analysis-001/sets.gmt" } });
        const result = (await tool.execute(tool.inputSchema.parse({ views: [{ view: invalid }] }), { ...ctx, messages }))._unsafeUnwrap();
        expect(result).toHaveProperty("shown", false);
        expect(result).toHaveProperty("reason", expect.stringContaining(`/analysis-001/sets.gmt: ${reason}`));
        expect(emitted).toEqual([]);
    });

    it("draws an independent chart while a reader request is pending", async () => {
        const requested = Promise.withResolvers<undefined>();
        const release = Promise.withResolvers<undefined>();
        const tool = createLookTool({
            pool: NO_REGIONS,
            workspaceFs: projectFiles(root),
            resolveAsset: resolveReportAssetFromInstallation,
            askDataReader: (_session, question) =>
                new ResultAsync(
                    (async () => {
                        requested.resolve(undefined);
                        await release.promise;
                        return memberships(question);
                    })(),
                ),
            readerOpts: QUICK,
        });
        const { ctx } = makeToolContext();
        const pending = tool.execute(tool.inputSchema.parse({ view }), ctx);
        const independent = { kind: "table", path: "counts.csv", chart: { type: "bar", x: "sample", y: "count" } };
        try {
            const drawn = await within(
                2_500,
                requested.promise.then(() => look(independent, undefined)),
            );
            if (drawn === undefined) throw new Error("the independent chart did not finish while the reader request was pending");
            expect(drawn.result).toMatchObject({ outcome: "looked", facts: { rows: { shown: 2 } } });
        } finally {
            release.resolve(undefined);
            expect((await pending)._unsafeUnwrap()).toMatchObject({ outcome: "looked" });
        }
    });

    it("reports the FASTQ sample for a named table", async () => {
        const readSample = { count: 100_000, truncated: true, qualityPositions: 10_000 };
        const { result, reads } = await look(
            { kind: "table", path: "reads.fq", sheet: "Read length", chart: { type: "line", x: "length", y: "reads" } },
            answers({
                facts: () => ({
                    viewer: "table",
                    readSample,
                    tables: [
                        { name: "Quality by position", rows: 0, columns: [] },
                        {
                            name: "Read length",
                            rows: 2,
                            columns: [
                                { name: "length", kind: "integer" },
                                { name: "reads", kind: "integer" },
                            ],
                        },
                    ],
                }),
                rows: () => ({
                    from: 0,
                    count: 2,
                    columns: [
                        [75, 76],
                        [34_000, 66_000],
                    ],
                }),
            }),
        );
        expect(result).toMatchObject({ outcome: "looked", facts: { readSample } });
        expect(reads[1]).toMatchObject({ kind: "rows", table: "Read length" });
    });

    it("looks at the BIOM abundance chart from the reader", async () => {
        const { result } = await look(
            { kind: "table", path: "abundance.biom", sheet: "Abundance", chart: { type: "normalized-bar", x: "sample", y: "count", group: "taxon" } },
            answers({
                facts: () => ({
                    viewer: "table",
                    tables: [
                        {
                            name: "Abundance",
                            rows: 2,
                            columns: [
                                { name: "taxon", kind: "text" },
                                { name: "sample", kind: "text" },
                                { name: "count", kind: "number" },
                            ],
                        },
                    ],
                }),
                rows: () => ({
                    from: 0,
                    count: 2,
                    columns: [
                        ["S1", "S1"],
                        [25, 75],
                        ["NA", "B"],
                    ],
                }),
            }),
        );
        if (result.outcome === "refused") throw new Error(result.reason);
        expect(result).toMatchObject({ facts: { rows: { file: 2, shown: 2 } } });
        expect(result.facts?.groups).toContainEqual({ name: "NA", rows: 1 });
    });

    it("refuses a response that stops before the last membership", async () => {
        const { result, picture } = await look(
            view,
            answers({
                facts: () => ({ viewer: "table", tables: [sets] }),
                rows: () => ({ from: 0, count: 0, columns: [[], []] }),
            }),
        );
        expect(reasonOf(result)).toContain("does not fit the question");
        expect(picture).toBeUndefined();
    });

    it("refuses a chart above the cell budget before asking for rows", async () => {
        const { result, reads } = await look(view, answers({ facts: () => ({ viewer: "table", tables: [{ ...sets, rows: 250_001 }] }) }));
        expect(reasonOf(result)).toContain("more cells than this chart can read");
        expect(reads).toEqual([{ kind: "facts" }]);
    });
});

describe("look at a map of cells", () => {
    const COUNT = 60;
    const header = { cells: COUNT, matching: COUNT, shown: COUNT };
    const facts = {
        viewer: "cells",
        ...header,
        shown: 1,
        features: 9,
        featureParts: 2,
        index: "barcode",
        maps: [
            { name: "X_pca", axes: { x: "PC1", y: "PC2" } },
            { name: "X_umap", axes: { x: "UMAP1", y: "UMAP2" } },
        ],
        columns: [
            { name: "sample", kind: "groups" },
            { name: "cell_type", kind: "groups" },
            { name: "counts", kind: "values" },
            { name: "CD4 (FITC-A)", kind: "values", cofactor: 150 },
        ],
    };
    const numbers = (value: (at: number) => number): Float32Array => Float32Array.from({ length: COUNT }, (_, at) => value(at));
    const cells = (more: object = {}): Answer =>
        answers({
            facts: () => ({ ...facts, ...more }),
            map: () => bytesOf({ ...header, ...more }, { x: numbers((at) => at), y: numbers((at) => at % 7) }),
            column: (read) =>
                read.kind === "column" && read.column.startsWith("CD4")
                    ? bytesOf(header, { values: numbers((at) => at * 10) })
                    : bytesOf(
                          { ...header, names: ["T cell", "B cell"] },
                          { codes: Int8Array.from({ length: COUNT }, (_, at) => (at < 40 ? 0 : at < 58 ? 1 : -1)) },
                      ),
            // A gene comes in two parts, and the last cell has no number.
            feature: (read) => {
                const from = read.kind === "feature" ? read.part * 30 : 0;
                return bytesOf(header, { values: numbers((at) => (at === 59 ? Number.NaN : at)).slice(from, from + 30) });
            },
        });

    it("scenario: A map as the app opens it", async () => {
        const { result, picture, reads, files } = await look({ kind: "cells", path: "study.h5ad" }, cells());

        expect(picture?.length).toBeGreaterThan(1_000);
        expect(files).toMatchObject([fileRead("study.h5ad", 3)]);
        expect(reads.slice(1)).toEqual([
            { kind: "map", map: "X_umap", limit: 50_000 },
            { kind: "column", column: "cell_type", limit: 50_000 },
        ]);
        expect(result).toMatchObject({
            cells: { map: "X_umap", color: "cell_type", cellsInFile: COUNT, cellsRead: COUNT },
            facts: {
                groups: [
                    { name: "T cell", rows: 40 },
                    { name: "B cell", rows: 18 },
                ],
            },
            leftOut: [],
        });
        expect(result.outcome === "looked" && result.cells?.sample).toBeUndefined();
    });

    it("scenario: The matrix folder of 10x", async () => {
        const { result, asked } = await look({ kind: "cells", path: "filtered" }, cells());

        expect(result).toMatchObject({ outcome: "looked", cells: { map: "X_umap" } });
        expect(new Set(asked.map(({ files }) => files.map(({ path }) => path).join(" ")))).toEqual(
            new Set(["filtered/matrix.mtx.gz filtered/barcodes.tsv.gz filtered/genes.tsv"]),
        );
    });

    it("scenario: A gene on the cells of a filter", async () => {
        const { result, reads } = await look(
            {
                kind: "cells",
                path: "study.h5ad",
                color: { by: "genes", genes: ["CD8A"] },
                filters: [
                    { kind: "set", column: "sample", values: ["T cell"] },
                    { kind: "region", map: "X_umap", region: { kind: "box", x: [10, 0], y: [0, 9] } },
                ],
            },
            cells(),
        );

        expect(reads.filter(({ kind }) => kind === "feature")).toEqual([0, 1].map((part) => ({ kind: "feature", feature: "CD8A", part, limit: 50_000 })));
        expect(result).toMatchObject({ outcome: "looked", cells: { color: "CD8A" }, facts: { rows: { file: COUNT, shown: 11 } } });
    });

    it("scenario: A channel of a cytometer draws as the app draws it, and its filter has the numbers of the file", async () => {
        const { result } = await look(
            {
                kind: "cells",
                path: "study.h5ad",
                color: { by: "column", column: "CD4 (FITC-A)" },
                filters: [{ kind: "number", column: "CD4 (FITC-A)", test: "greaterThanOrEqual", value: 500 }],
            },
            cells(),
        );

        expect(result).toMatchObject({ cells: { color: "asinh(CD4 (FITC-A) / 150)" }, facts: { rows: { shown: 10 } } });
    });

    it("scenario: A gene with the name of a column, in a file whose parts depend on the cells", async () => {
        const gene = facts.columns.map((column) => (column.name === "counts" ? { ...column, name: "CD8A" } : column));
        const answer = cells();
        const { result, reads } = await look({ kind: "cells", path: "study.h5ad", color: { by: "genes", genes: ["CD8A"] } }, (question) =>
            question.read.kind === "facts"
                ? ok({ ...facts, columns: gene, featureParts: question.read.limit === 50_000 ? 2 : 1 })
                : question.read.kind === "column"
                  ? err({ type: "bad_request" })
                  : answer(question),
        );

        expect(reads.filter(({ kind }) => kind === "feature")).toHaveLength(2);
        expect(result).toMatchObject({ outcome: "looked", cells: { color: "CD8A (gene)" } });
    });

    it("scenario: A filter on a column with the name that the table gives to a gene", async () => {
        const own = [...facts.columns, { name: "CD8A", kind: "values" }, { name: "CD8A (gene)", kind: "values" }];
        const answer = cells({ columns: own });
        const { result, reads } = await look(
            {
                kind: "cells",
                path: "study.h5ad",
                color: { by: "genes", genes: ["CD8A"] },
                filters: [{ kind: "number", column: "CD8A (gene)", test: "greaterThanOrEqual", value: 500 }],
            },
            (question) =>
                question.read.kind === "column" && question.read.column === "CD8A (gene)"
                    ? ok(bytesOf(header, { values: numbers((at) => at * 10) }))
                    : answer(question),
        );

        expect(reads.filter(({ kind }) => kind === "column")).toEqual([{ kind: "column", column: "CD8A (gene)", limit: 50_000 }]);
        // The column has 10 cells with this value, and the gene has none.
        expect(result).toMatchObject({ outcome: "looked", facts: { rows: { file: COUNT, shown: 10 } } });
    });

    it("scenario: The names of many columns, each one below the limit", async () => {
        const names = Array.from({ length: 12 }, (_, at) => `group ${String(at)}`);
        const long = answers({
            facts: () => ({ ...facts, columns: [...facts.columns, ...names.map((name) => ({ name, kind: "groups" }))] }),
            map: () => bytesOf(header, { x: numbers((at) => at), y: numbers((at) => at) }),
            // One cell has the long name, thus the rows are small and the texts beside them are not.
            column: () =>
                bytesOf({ ...header, names: ["T cell", "x".repeat(5_000_000)] }, { codes: Int8Array.from({ length: COUNT }, (_, at) => (at === 59 ? 1 : 0)) }),
        });
        const filters = names.map((column) => ({ kind: "set", column, values: ["T cell"] }));
        const { result, reads } = await look({ kind: "cells", path: "study.h5ad", color: { by: "column", column: "group 0" }, filters }, long);

        expect(reasonOf(result)).toContain("the names in the file are too long for a picture");
        expect(reads.filter(({ kind }) => kind === "column").length).toBeLessThan(6);
    });

    it("scenario: Names whose JSON is longer than their characters", async () => {
        const long = answers({
            facts: () => facts,
            map: () => bytesOf(header, { x: numbers((at) => at), y: numbers((at) => at) }),
            column: () => bytesOf({ ...header, names: ["\u0001".repeat(60_000)] }, { codes: new Int8Array(COUNT) }),
        });
        const { result } = await look({ kind: "cells", path: "study.h5ad" }, long);

        expect(reasonOf(result)).toContain("the names in the file are too long for a picture");
    });

    it("scenario: A long name of a group takes no memory for each cell", async () => {
        const long = answers({
            facts: () => facts,
            map: () => bytesOf(header, { x: numbers((at) => at), y: numbers((at) => at) }),
            column: () => bytesOf({ ...header, names: ["x".repeat(1_000_000)] }, { codes: new Int8Array(COUNT) }),
        });
        const { result } = await look({ kind: "cells", path: "study.h5ad" }, long);

        expect(reasonOf(result)).toContain("the names in the file are too long for a picture");
    });

    it("scenario: A column with the name of an axis", async () => {
        const own = { ...facts, columns: [...facts.columns, { name: "UMAP1", kind: "values" }] };
        const { result } = await look(
            { kind: "cells", path: "study.h5ad", filters: [{ kind: "number", column: "UMAP1", test: "greaterThanOrEqual", value: 500 }] },
            answers({
                facts: () => own,
                map: () => bytesOf(header, { x: numbers((at) => at), y: numbers((at) => at) }),
                column: (read) =>
                    read.kind === "column" && read.column === "UMAP1"
                        ? bytesOf(header, { values: numbers((at) => at * 10) })
                        : bytesOf({ ...header, names: ["T cell"] }, { codes: new Int8Array(COUNT) }),
            }),
        );

        expect(result).toMatchObject({ facts: { rows: { file: COUNT, shown: 10 } } });
    });

    it("scenario: A sample of a large file", async () => {
        const { result } = await look({ kind: "cells", path: "study.h5ad" }, cells({ cells: 1_000_000 }));

        expect(result).toMatchObject({ cells: { cellsInFile: 1_000_000, cellsRead: COUNT } });
        expect(result.outcome === "looked" && result.cells?.sample).toContain("no counts of the file");
    });

    it.each([
        [{ map: "X_tsne" }, 'the file has no map "X_tsne"; its maps are "X_pca", "X_umap"'],
        [{ color: { by: "genes", genes: ["A", "B"] } }, "look at each gene on its own"],
        [{ filters: [{ kind: "region", map: "X_pca", region: { kind: "box", x: [0, 1], y: [0, 1] } }] }, 'the filter is a region of the map "X_pca"'],
        [{ filters: [{ kind: "rows", rows: [{ row: 1, name: "a" }] }] }, "a filter of single cells has no picture here"],
    ])("scenario: A view that the picture cannot have, of %j", async (members, reason) => {
        const { result, picture } = await look({ kind: "cells", path: "study.h5ad", ...members }, cells());

        expect(reasonOf(result)).toContain(reason);
        expect(picture).toBeUndefined();
    });

    it("scenario: A gene that the file does not have", async () => {
        const answer = (question: DataReaderQuestion): Result<unknown, DataReaderFault> =>
            question.read.kind === "feature" ? err({ type: "not_found" }) : cells()(question);
        const { result } = await look({ kind: "cells", path: "study.h5ad", color: { by: "genes", genes: ["CD8a"] } }, answer);

        expect(reasonOf(result)).toContain('the file has no column and no gene "CD8a"');
    });
});
