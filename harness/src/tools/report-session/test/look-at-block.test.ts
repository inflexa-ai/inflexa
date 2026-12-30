/** The tests of the look tool, over a session in memory and the picture library of the installation. */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ChartBlock } from "../../../contracts/report-blocks.js";
import { computeSha256 } from "../../../lib/fs-helpers.js";
import { withDrawingSlot } from "../../../lib/host-workers.js";
import type { DraftBlock, DraftDocument } from "../../../report-model/draft.js";
import { createFixtureResolver } from "../../../report-model/fixture-resolver.js";
import { parseDelimited } from "../../../report-model/production-resolver.js";
import type { ReportSnapshot } from "../../../report-model/reference-resolver.js";
import { CHART_PAGE_WIDTH_PX } from "../../../report-render/design.js";
import { imageBox } from "../../../report-render/figure-image.js";
import { readAccessOver } from "../../../workspace/__fixtures__/read-access.js";
import { readToolResultImages } from "../../define-tool.js";
import { memorySession, sessionContext, type MemorySession } from "../__fixtures__/session.js";
import { resolveReportAssetFromInstallation } from "../../../report-render/asset-lookup.js";
import { createLookAtBlockTool, LOOK_BLOCK_LIMIT, type LookAtBlockResult } from "../look-at-block.js";
import { createPreviewReportTool } from "../preview-report.js";

const SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="300" height="100"><rect width="300" height="100" fill="red"/></svg>';
const FIGURES = {
    "figures/scheme.svg": Buffer.from(SVG),
    "figures/blot.webp": Buffer.from("WEBP"),
    "figures/scan.png": Buffer.alloc(4_000_000),
    "figures/large.png": Buffer.alloc(3_000_000),
};
const hashOf = (path: keyof typeof FIGURES): string => computeSha256(FIGURES[path]);
/** The rows of a real MAF, in which a gene of a sample can have more than one mutation. */
const mafRows = () => parseDelimited(readFileSync(new URL("../../../report-render/__fixtures__/tcga-laml.maf", import.meta.url), "utf8"), "\t") ?? [];
const snapshot: ReportSnapshot = {
    artifacts: {
        "data/data_mutations.tsv": { hash: "sha256:bb", rows: mafRows() },
        "data/x.csv": {
            hash: "sha256:aa",
            rows: [
                { gene: "TP53", lfc: 2 },
                { gene: "MYC", lfc: -1 },
            ],
        },
        "figures/scheme.svg": { hash: hashOf("figures/scheme.svg") },
        "figures/blot.webp": { hash: hashOf("figures/blot.webp") },
        "figures/large.png": { hash: hashOf("figures/large.png") },
        "figures/scan.png": { hash: hashOf("figures/scan.png") },
    },
};
const chart: ChartBlock = {
    kind: "chart",
    id: "c",
    chartType: "bar",
    encoding: { x: "gene", y: "lfc" },
    binding: { kind: "artifact-table", path: "data/x.csv", hash: "sha256:aa" },
};
const figure = (id: string, path: keyof typeof FIGURES): DraftBlock => ({ kind: "figure", id, binding: { kind: "artifact-file", path, hash: hashOf(path) } });

function draft(...blocks: DraftBlock[]): DraftDocument {
    return { title: "Report", sections: [{ kind: "section", id: "s1", title: "Intro", blocks }] };
}

const PROSE: DraftBlock[] = [{ kind: "text", id: "prose", content: { prose: "It rises." } }];
const DRAFT = draft(chart, figure("svg", "figures/scheme.svg"), figure("webp", "figures/blot.webp"), figure("scan", "figures/scan.png"), {
    kind: "text",
    id: "prose",
    content: { prose: "It rises." },
});

let root: string;

beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "look-at-block-"));
    for (const [path, bytes] of Object.entries(FIGURES)) await Bun.write(join(root, path), bytes);
});

afterAll(() => rm(root, { recursive: true, force: true }));

const over = ({ gateway }: MemorySession) => ({
    gateway,
    makeResolver: () => Promise.resolve(createFixtureResolver()),
    readAccess: readAccessOver(root),
    resolveAsset: resolveReportAssetFromInstallation,
});

async function look(session: MemorySession, ...blockIds: string[]): Promise<LookAtBlockResult> {
    return (await createLookAtBlockTool(over(session)).execute({ blockIds }, sessionContext("t1").ctx))._unsafeUnwrap();
}

/** The reason that a look gives for its one block. */
function detailOf(result: LookAtBlockResult): string | undefined {
    const [block] = result.outcome === "looked" ? result.blocks : [];
    return block?.shown === false ? block.detail : undefined;
}

async function chartsToLookAt(session: MemorySession): Promise<string[]> {
    const result = (await createPreviewReportTool(over(session)).execute({}, sessionContext("t1").ctx))._unsafeUnwrap();
    if (result.outcome !== "rendered") throw new Error(result.outcome);
    return result.chartsToLookAt;
}

describe("the look at a block", () => {
    it("gives the picture of a chart at the width of the report, and the chart then needs no look until it changes", async () => {
        const session = memorySession("t1", DRAFT, snapshot);
        expect(await chartsToLookAt(session)).toEqual(["c"]);

        const result = await look(session, "c");
        expect(result).toMatchObject({ outcome: "looked", blocks: [{ blockId: "c", shown: true }] });
        const [image, ...rest] = readToolResultImages(result);
        expect([image?.mediaType, rest.length]).toEqual(["image/png", 0]);
        expect(imageBox({ mediaType: "image/png", bytes: Buffer.from(image?.base64 ?? "", "base64") })?.widthPx).toBe(CHART_PAGE_WIDTH_PX);
        expect(await chartsToLookAt(session)).toEqual([]);

        session.amend(draft(chart, { kind: "text", id: "prose", content: { prose: "It falls." } }));
        expect(await chartsToLookAt(session)).toEqual([]);
        session.amend(draft({ ...chart, orientation: "horizontal" }));
        expect(await chartsToLookAt(session)).toEqual(["c"]);
    });

    it("draws an SVG figure to a PNG, and gives a raster figure as it is", async () => {
        const session = memorySession("t1", DRAFT, snapshot);
        const [svg] = readToolResultImages(await look(session, "svg"));
        expect(imageBox({ mediaType: "image/png", bytes: Buffer.from(svg?.base64 ?? "", "base64") })).toEqual({
            widthPx: CHART_PAGE_WIDTH_PX,
            heightPx: CHART_PAGE_WIDTH_PX / 3,
        });
        expect(readToolResultImages(await look(session, "webp"))).toEqual([
            { mediaType: "image/webp", base64: Buffer.from("WEBP").toString("base64"), label: "webp" },
        ]);
    });

    it("gives the reason for a block with no picture, and for an image that a model does not take", async () => {
        const session = memorySession("t1", DRAFT, snapshot);
        expect(detailOf(await look(session, "prose"))).toBe("no chart block and no figure block of the draft has the id prose");
        expect(detailOf(await look(session, "scan"))).toContain("4000000 bytes");
    });

    it("gives no picture when the look does not save, thus no look counts in silence", async () => {
        const session = memorySession("t1", DRAFT, snapshot);
        session.failWrites();
        const result = await look(session, "c");
        expect(detailOf(result)).toBe("the look did not save: the store is down");
        expect(readToolResultImages(result)).toEqual([]);
    });

    it("shows a list of blocks in the order of the request, with the id of each one, and a block with no picture stops no other", async () => {
        const session = memorySession("t1", draft(chart, { ...chart, id: "d" }, figure("webp", "figures/blot.webp"), ...PROSE), snapshot);
        const result = await look(session, "webp", "prose", "d", "c", "d");
        expect(result).toMatchObject({
            outcome: "looked",
            blocks: [
                { blockId: "webp", shown: true },
                { blockId: "prose", shown: false },
                { blockId: "d", shown: true },
                { blockId: "c", shown: true },
            ],
        });
        expect(readToolResultImages(result).map(({ label }) => label)).toEqual(["webp", "d", "c"]);
        expect(await chartsToLookAt(session)).toEqual([]);
    });

    it("a cancel of a look that waits for a drawing of another one ends it", async () => {
        const release = Promise.withResolvers<undefined>();
        const held = withDrawingSlot(undefined, () => release.promise);
        const controller = new AbortController();
        const session = memorySession("t1", DRAFT, snapshot);
        const looked = createLookAtBlockTool(over(session)).execute({ blockIds: ["c"] }, { ...sessionContext("t1").ctx, signal: controller.signal });
        controller.abort();

        const result = await Promise.race([looked, Bun.sleep(5_000)]);
        release.resolve(undefined);
        (await held)._unsafeUnwrap();
        expect(result && detailOf(result._unsafeUnwrap())).toBe("the picture did not draw (aborted)");
    }, 20_000);

    it("shows the oncoprint of a real MAF with more than one mutation of a gene in a sample", async () => {
        const oncoprint: ChartBlock = {
            kind: "chart",
            id: "onco",
            chartType: "oncoprint",
            encoding: { x: "Tumor_Sample_Barcode", y: "Hugo_Symbol", value: "Variant_Classification" },
            binding: { kind: "artifact-table", path: "data/data_mutations.tsv", hash: "sha256:bb" },
        };
        const session = memorySession("t1", draft(oncoprint, ...PROSE), snapshot);
        expect(await look(session, "onco")).toMatchObject({ outcome: "looked", blocks: [{ blockId: "onco", shown: true }] });
    });

    it("stops at the total size of one look, and a smaller picture after it still shows", async () => {
        const large = ["l1", "l2", "l3", "l4"].map((id) => figure(id, "figures/large.png"));
        const session = memorySession("t1", draft(...large, chart, ...PROSE), snapshot);
        const result = await look(session, "l1", "l2", "l3", "l4", "c");
        // Three pictures of 3 MB fit in 10 MB, a fourth does not, and the small chart still fits.
        expect(result.outcome === "looked" ? result.blocks.map(({ shown }) => shown) : result.outcome).toEqual([true, true, true, false, true]);
    });

    it("keeps the pictures that need no draw when the picture library does not load", async () => {
        const session = memorySession("t1", DRAFT, snapshot);
        const resolveAsset = (specifier: string): string => {
            throw new Error(`no file for ${specifier}`);
        };
        const tool = createLookAtBlockTool({ ...over(session), resolveAsset });
        const result = (await tool.execute({ blockIds: ["c", "webp"] }, sessionContext("t1").ctx))._unsafeUnwrap();
        expect(result).toMatchObject({
            outcome: "looked",
            blocks: [
                { blockId: "c", shown: false },
                { blockId: "webp", shown: true },
            ],
        });
        expect(await chartsToLookAt(session)).toEqual(["c"]);
    });

    it("refuses a list past the limit of one look, and an empty list", () => {
        const { inputSchema } = createLookAtBlockTool(over(memorySession("t1", DRAFT, snapshot)));
        const ids = (count: number): string[] => Array.from({ length: count }, (_, index) => `c${String(index)}`);
        expect([0, 1, LOOK_BLOCK_LIMIT, LOOK_BLOCK_LIMIT + 1].map((count) => inputSchema.safeParse({ blockIds: ids(count) }).success)).toEqual([
            false,
            true,
            true,
            false,
        ]);
    });
});
