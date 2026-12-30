import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { crc32, deflateSync, gzipSync } from "node:zlib";

import type { ModelMessage } from "ai";
import { err, type Result } from "neverthrow";

import { resolveReportAssetFromInstallation } from "../../../report-render/asset-lookup.js";
import { imageBox } from "../../../report-render/figure-image.js";
import { createDrawSvg, createDrawView } from "../../../report-render/picture.js";
import type { ViewFiles } from "../../../report-render/view-card.js";
import { FileViewSchema } from "../../../contracts/view.js";
import type { ViewFile } from "../../../workspace/decode-tasks.js";
import { makeToolContext } from "../../__fixtures__/tool-context.js";
import { readToolResultImages } from "../../define-tool.js";
import { messageWith, NO_REGIONS, projectFiles, writeFiles } from "../__fixtures__/open-view.js";
import { createLookTool } from "../look.js";

// The product stops a drawing after 50 s, thus a slow machine must not fail a drawing that the product permits.
setDefaultTimeout(60_000);

let root: string;
const SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="10"><rect width="20" height="10" fill="#ff0000"/></svg>';

/** A PNG of random colors, which no compression makes smaller. */
function noisePng(side: number): Buffer {
    const chunk = (type: string, data: Uint8Array): Buffer => {
        const body = Buffer.concat([Buffer.from(type), data]);
        const [size, sum] = [Buffer.alloc(4), Buffer.alloc(4)];
        size.writeUInt32BE(data.length);
        sum.writeUInt32BE(crc32(body));
        return Buffer.concat([size, body, sum]);
    };
    const header = Buffer.alloc(13);
    header.writeUInt32BE(side, 0);
    header.writeUInt32BE(side, 4);
    header.set([8, 2, 0, 0, 0], 8);
    const row = side * 3 + 1;
    const pixels = Buffer.alloc(row * side);
    let seed = 1;
    for (let at = 0; at < pixels.length; at += 1) {
        seed = (seed * 48_271) % 2_147_483_647;
        pixels[at] = at % row === 0 ? 0 : seed & 0xff;
    }
    const signature = Buffer.from("89504e470d0a1a0a", "hex");
    return Buffer.concat([signature, chunk("IHDR", header), chunk("IDAT", deflateSync(pixels, { level: 1 })), chunk("IEND", Buffer.alloc(0))]);
}

const MAF = new URL("../../../report-render/__fixtures__/tcga-laml.maf", import.meta.url);

beforeAll(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), "look-")));
    const pngOf = async (widthPx: number) => (await createDrawSvg(resolveReportAssetFromInstallation)(new TextEncoder().encode(SVG), widthPx))._unsafeUnwrap();
    await writeFiles(root, {
        "own/de.csv": "gene,x,y\nISG15,1,2\nMYC,2,3\nTP53,3,4\n",
        "own/data_mutations.txt": await readFile(MAF),
        "own/cohort.maf.gz": gzipSync(Buffer.concat([Buffer.from("#version 2.4\n"), await readFile(MAF)])),
        "own/doc.pdf": "%PDF",
        "own/small.png": await pngOf(200),
        "own/large.png": await pngOf(4_000),
        "own/noise.png": noisePng(1_568),
        "own/cut.png": noisePng(300).subarray(0, 2_000),
        "s1/files/small.png": await pngOf(200),
        "own/tall.svg": SVG.replaceAll('height="10"', 'height="400"'),
        "own/thin.svg": SVG.replaceAll('width="20"', 'width="1"').replaceAll('height="10"', 'height="1000"'),
        "own/plot.svg": SVG,
        "own/plot.webp": "RIFF",
        "own/damaged.png": "not a picture",
        "own/x.bam": "BAM",
        "own/cells.ome.tif": "II*",
        "s1/files/de.csv": "gene,x,y\nISG15,1,2\nMYC,2,3\n",
    });
});

afterAll(() => rm(root, { recursive: true, force: true }));

async function look(view: object, messages: readonly ModelMessage[] = messageWith(), workspaceFs = projectFiles(root)) {
    const tool = createLookTool({ pool: NO_REGIONS, workspaceFs, resolveAsset: resolveReportAssetFromInstallation });
    const { ctx, emitted } = makeToolContext();
    const result = (await tool.execute(tool.inputSchema.parse({ view }), { ...ctx, messages }))._unsafeUnwrap();
    expect(emitted).toEqual([]);
    const [picture] = readToolResultImages(result);
    const box = picture && imageBox({ mediaType: picture.mediaType, bytes: Buffer.from(picture.base64, "base64") });
    return { result, box, bytes: picture === undefined ? 0 : Buffer.from(picture.base64, "base64").length };
}

describe("look", () => {
    it("scenario: The open chart as the person has it", async () => {
        const chart = { type: "scatter", x: "x", y: "y" };
        const filters = [{ kind: "number", column: "x", test: "greaterThan", value: 1 }];
        const open = messageWith({ kind: "table", source: { path: "/analysis-001/de.csv" }, chart, filters });

        const { result, box } = await look({ kind: "table", path: "de.csv" }, open);

        expect(result).toMatchObject({ outcome: "looked", facts: { rows: { file: 3, shown: 2 } } });
        expect(box?.widthPx).toBeGreaterThan(0);
    });

    it.each(["data_mutations.txt", "cohort.maf.gz"])("scenario: A real MAF with more than one mutation of a gene in a sample, %s", async (path) => {
        const chart = { type: "oncoprint", x: "Tumor_Sample_Barcode", y: "Hugo_Symbol", value: "Variant_Classification" };

        const { result, box } = await look({ kind: "table", path, chart });

        expect(result).toMatchObject({ outcome: "looked", facts: { rows: { file: 234, shown: 234 } } });
        expect(box?.widthPx).toBeGreaterThan(0);
    });

    it.each([
        ["small.png", { width: 200, height: 100 }, { widthPx: 200, heightPx: 100 }],
        ["large.png", { width: 4_000, height: 2_000 }, { widthPx: 1_568, heightPx: 784 }],
    ])("scenario: A picture that a run made, %s", async (path, pixels, drawn) => {
        const { result, box } = await look({ kind: "file", path });

        expect(result).toMatchObject({ outcome: "looked", pixels });
        expect(box).toEqual(drawn);
    });

    it("scenario: An SVG picture", async () => {
        const { result, box } = await look({ kind: "file", path: "plot.svg" });

        expect(result.outcome).toBe("looked");
        expect(box).toEqual({ widthPx: 1_200, heightPx: 600 });
    });

    it("scenario: A picture that is too large for a model", async () => {
        const { result, box, bytes } = await look({ kind: "file", path: "noise.png" });

        expect(result).toMatchObject({ outcome: "looked", pixels: { width: 1_568, height: 1_568 } });
        expect(bytes).toBeLessThanOrEqual(3_750_000);
        expect(box?.widthPx).toBeGreaterThan(500);
    });

    it("scenario: A tall SVG picture", async () => {
        expect((await look({ kind: "file", path: "tall.svg" })).box).toEqual({ widthPx: 78, heightPx: 1_560 });
        expect((await look({ kind: "file", path: "thin.svg" })).box).toEqual({ widthPx: 1, heightPx: 1_000 });
    });

    it.each([
        { kind: "file", path: "/project/s1/small.png" },
        { kind: "file", path: "small.png" },
        { kind: "table", path: "/project/s1/de.csv", chart: { type: "scatter", x: "lfc", y: "y" } },
        { kind: "table", path: "/project/s1/de.csv", chart: { type: "scatter", x: "x", y: "y" } },
    ])("scenario: The person loses the right to a file while it draws, of %j", async (view) => {
        const { result, box } = await look(view, messageWith(), projectFiles(root, { leavesAfterRead: true }));

        if (result.outcome !== "refused") throw new Error("the look gave a picture");
        expect(result.reason).toBe("you cannot read each file of the call any more; nothing was shown");
        expect(box).toBeUndefined();
    });

    it("scenario: A picture that waits for another drawing loads no file", async () => {
        const reading = Promise.withResolvers<undefined>();
        const held = Promise.withResolvers<Result<ViewFiles<ViewFile>, string>>();
        const table = FileViewSchema.parse({ kind: "table", source: { path: "t.csv" } });
        if (table.kind !== "table") throw new Error("the test needs a table");
        const first = createDrawView(resolveReportAssetFromInstallation)(
            {
                title: undefined,
                view: { ...table, chart: { type: "scatter", x: "a", y: "b" } },
                limits: { markupBytes: 1, cardChars: 1 },
                budget: { bytes: 1, cells: 1 },
            },
            () => {
                reading.resolve(undefined);
                return held.promise;
            },
        ).then((drawn) => drawn._unsafeUnwrapErr());
        const release = (): void => held.resolve(err("released"));
        await reading.promise;
        const files = projectFiles(root);
        const read: unknown[] = [];
        const second = look({ kind: "file", path: "small.png" }, messageWith(), {
            ...files,
            readFile: (args) => {
                read.push(args.path);
                return files.readFile(args);
            },
        });
        await Bun.sleep(300);
        const whileItWaits = [...read];
        release();

        expect(await first).toBe("released");
        expect((await second).result.outcome).toBe("looked");
        expect([whileItWaits, read]).toEqual([[], ["/analysis-001/small.png"]]);
    });

    it.each([
        [{ kind: "table", path: "de.csv" }, "the view names no chart"],
        [{ kind: "table", path: "de.csv", chart: { type: "scatter", x: "lfc", y: "y" } }, "has no column lfc"],
        [{ kind: "file", path: "gone.png" }, "gone.png: no file is there"],
        [{ kind: "file", path: "damaged.png" }, "the file is damaged"],
        [{ kind: "file", path: "cut.png" }, "the file is damaged"],
        [{ kind: "file", path: "plot.webp" }, "a PNG, JPEG, GIF, or SVG picture"],
        [{ kind: "file", path: "doc.pdf" }, "you did not see doc.pdf, thus do not say what it shows: only the app draws this file"],
        [{ kind: "file", path: "cells.ome.tif" }, "you did not see cells.ome.tif, thus do not say what it shows: only the app draws this file"],
        [{ kind: "cells", path: "x.bam" }, "you did not see x.bam, thus do not say what it shows: only the app draws a map of cells"],
        [{ kind: "image", path: "cells.ome.tif" }, "you did not see cells.ome.tif, thus do not say what it shows: only the app draws an image with channels"],
        [{ kind: "volume", path: "x.bam" }, "you did not see x.bam, thus do not say what it shows: only the app draws a scan"],
        [{ kind: "genome", path: "x.bam" }, "you did not see x.bam, thus do not say what it shows: only the app draws a genome"],
        [{ kind: "structure", path: "x.bam" }, "you did not see x.bam, thus do not say what it shows: only the app draws a structure"],
        [{ kind: "image", path: "small.png" }, "give small.png the kind `file`"],
    ])("scenario: A refusal says why there is no picture, of %j", async (view, reason) => {
        const { result, box } = await look(view);

        if (result.outcome !== "refused") throw new Error("the look gave a picture");
        expect(result.reason).toContain(reason);
        expect(box).toBeUndefined();
    });
});
