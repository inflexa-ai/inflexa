import { describe, expect, it } from "bun:test";
import { strFromU8, unzipSync } from "fflate";

import type { Block } from "../../contracts/report-blocks.js";
import type { ReportView } from "../../contracts/report-view.js";
import { buildReportView } from "../build-view.js";
import { createReportFiles } from "../export-files.js";
import { FIXTURE_DOCUMENT, FIXTURE_VALUES, readFixtureFigure } from "../fixture.js";

/** One image of 6 by 4 pixels in each raster type of a figure. */
const IMAGES: Readonly<Record<string, string>> = {
    png: "iVBORw0KGgoAAAANSUhEUgAAAAYAAAAEAQMAAACXytwAAAAAIGNIUk0AAHomAACAhAAA+gAAAIDoAAB1MAAA6mAAADqYAAAXcJy6UTwAAAADUExURcgePMPouXoAAAAHdElNRQfqDBUXNAR8ElrzAAAAJXRFWHRkYXRlOmNyZWF0ZQAyMDI2LTEyLTIxVDIzOjUyOjA0KzAwOjAwyKPwnAAAACV0RVh0ZGF0ZTptb2RpZnkAMjAyNi0xMi0yMVQyMzo1MjowNCswMDowMLn+SCAAAAAodEVYdGRhdGU6dGltZXN0YW1wADIwMjYtMTItMjFUMjM6NTI6MDQrMDA6MDDu62n/AAAAC0lEQVQI12NggAAAAAgAAS8g3TEAAAAASUVORK5CYII=",
    jpeg: "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAMCAgICAgMCAgIDAwMDBAYEBAQEBAgGBgUGCQgKCgkICQkKDA8MCgsOCwkJDRENDg8QEBEQCgwSExIQEw8QEBD/2wBDAQMDAwQDBAgEBAgQCwkLEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBD/wAARCAAEAAYDAREAAhEBAxEB/8QAFAABAAAAAAAAAAAAAAAAAAAAB//EABQQAQAAAAAAAAAAAAAAAAAAAAD/xAAVAQEBAAAAAAAAAAAAAAAAAAAGCP/EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAMAwEAAhEDEQA/AAoaW6//2Q==",
    gif: "R0lGODlhBgAEAPAAAMgePAAAACH5BAAAAAAALAAAAAAGAAQAAAIEhI+pVwA7",
    webp: "UklGRjgAAABXRUJQVlA4ICwAAABwAQCdASoGAAQAAgA0JaACdAFAAAD+7/3DBskU3I/+ysf/6Vj//SsfwqAAAA==",
};

const files = createReportFiles();

async function partsOf(view: ReportView): Promise<Record<string, Uint8Array>> {
    return unzipSync((await files.docx(view))._unsafeUnwrap());
}

const textOfPart = (parts: Record<string, Uint8Array>, name: string): string => strFromU8(parts[name] ?? new Uint8Array());

async function fixtureView(): Promise<ReportView> {
    return (await buildReportView({ document: FIXTURE_DOCUMENT, values: FIXTURE_VALUES, readFigure: readFixtureFigure }))._unsafeUnwrap();
}

describe("the Word file of a report", () => {
    it("holds each block of the fixture, with a picture of the chart and of the SVG figure", async () => {
        const parts = await partsOf(await fixtureView());
        const document = textOfPart(parts, "word/document.xml");
        for (const text of [
            "Samples sequenced",
            "18,432",
            "log2FoldChange",
            "Gene set enrichment over",
            "Volcano plot of the",
            "The duplicate rate stayed",
            "References",
        ]) {
            expect(document).toContain(text);
        }
        const media = Object.keys(parts).filter((name) => name.startsWith("word/media/"));
        expect(media).toEqual(["word/media/image1.png", "word/media/image2.png"]);
        expect(document.split("<w:drawing>").length - 1).toBe(2);
    });

    it("gives the same bytes for two writes of one view", async () => {
        const view = await fixtureView();
        const first = (await files.docx(view))._unsafeUnwrap();
        const second = (await files.docx(view))._unsafeUnwrap();
        expect(Buffer.from(first).equals(Buffer.from(second))).toBe(true);
    });

    it("keeps a PNG, a JPEG, and a GIF as they are at their own size, and states that Word shows no WebP", async () => {
        const types = Object.keys(IMAGES);
        const blocks = types.map((type): Block => ({
            kind: "figure",
            id: type,
            caption: type,
            binding: { kind: "artifact-file", run: "r1", path: `${type}.${type}`, hash: "sha256:aa" },
        }));
        const view = await buildReportView({
            document: { title: "Images", sections: [{ kind: "section", id: "s", title: "S", blocks }] },
            values: Object.fromEntries(types.map((type) => [type, { type: "file" as const, path: `${type}.${type}` }])),
            readFigure: ({ blockId }) =>
                Promise.resolve({ outcome: "read", mediaType: `image/${blockId}`, bytes: Buffer.from(IMAGES[blockId] ?? "", "base64") }),
        });
        const parts = await partsOf(view._unsafeUnwrap());
        const document = textOfPart(parts, "word/document.xml");
        for (const [index, type] of ["png", "jpeg", "gif"].entries()) {
            expect(Buffer.from(parts[`word/media/image${String(index + 1)}.${type}`] ?? []).toString("base64")).toBe(IMAGES[type] ?? "");
        }
        // 6 by 4 CSS pixels at 9,525 EMU for each pixel.
        expect(document.split('<wp:extent cx="57150" cy="38100"/>').length - 1).toBe(3);
        expect(document.split("This image has a format that Word does not show.").length - 1).toBe(1);
    });

    it("drops the characters that XML refuses, and escapes the markup of a text", async () => {
        const view = await buildReportView({
            document: {
                title: "A & <b>\u0000\ud800",
                sections: [{ kind: "section", id: "s", title: "S", blocks: [{ kind: "text", id: "t", content: { prose: "x</w:t>" } }] }],
            },
            values: {},
            readFigure: readFixtureFigure,
        });
        const document = textOfPart(await partsOf(view._unsafeUnwrap()), "word/document.xml");
        expect(document).toContain("A &amp; &lt;b&gt;</w:t>");
        expect(document).toContain("x&lt;/w:t&gt;");
    });
});
