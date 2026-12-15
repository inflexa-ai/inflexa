import { describe, expect, test } from "bun:test";
import { zipSync } from "fflate";

import { runHostTask, transferable } from "../../lib/host-workers.js";
import { readContainer, ZIP_PART_READOUT_BYTES } from "../container-readout.js";

const APP_XML = "<Properties><Pages>4</Pages><Words>1200</Words></Properties>";
const WORKBOOK_XML = '<workbook><sheets><sheet name="counts" sheetId="1"/><sheet sheetId="2" name="samples"/></sheets></workbook>';

function zipOf(entries: Record<string, string | Uint8Array>): ArrayBuffer {
    const files: Record<string, Uint8Array> = {};
    for (const [name, content] of Object.entries(entries)) files[name] = typeof content === "string" ? new TextEncoder().encode(content) : content;
    return transferable(zipSync(files));
}

/** The bytes of a file as the readout gets them: a buffer of its own. */
function bytesOf(buffer: Buffer): ArrayBuffer {
    return transferable(Buffer.from(buffer));
}

describe("a DOCX readout", () => {
    test("reads the part count, the pages, and the words", () => {
        const docx = zipOf({ "docProps/app.xml": APP_XML, "word/document.xml": "<document/>" });

        expect(readContainer("docx", "methods.docx", docx)).toEqual({ fields: { parts: 2, pages: 4, words: 1200 } });
    });

    test("a zip bomb: an entry over the entry cap is not opened", () => {
        const docx = zipOf({ "docProps/app.xml": new Uint8Array(ZIP_PART_READOUT_BYTES + 1) });

        expect(readContainer("docx", "bomb.docx", docx)).toEqual({ fields: { parts: 1 } });
    });

    test("runs in a decode worker", async () => {
        const bytes = zipOf({ "docProps/app.xml": APP_XML });

        const answer = await runHostTask({ kind: "container-readout", bytes, path: "methods.docx", format: "docx" }, { transfer: [bytes] });

        expect(answer._unsafeUnwrap()).toEqual({ kind: "readout", readout: { fields: { parts: 1, pages: 4, words: 1200 } } });
    });

    test("a file that is not a zip gives a reason", () => {
        expect(readContainer("docx", "old.docx", bytesOf(Buffer.from("not a zip")))).toEqual({
            fields: {},
            unavailable: "the document is not a readable zip: the zip is damaged",
        });
    });
});

describe("an XLSX readout", () => {
    test("reads the sheet names", () => {
        const xlsx = zipOf({ "xl/workbook.xml": WORKBOOK_XML, "xl/worksheets/sheet1.xml": "<worksheet/>" });

        expect(readContainer("excel", "samples.xlsx", xlsx)).toEqual({ fields: { sheetCount: 2, sheets: "counts, samples" } });
    });

    test("a workbook of open sheet tags reads in linear time", () => {
        const xlsx = zipOf({ "xl/workbook.xml": "<sheet ".repeat(120_000) });
        const started = performance.now();

        expect(readContainer("excel", "x.xlsx", xlsx)).toEqual({ fields: { sheetCount: 0, sheets: "" } });
        expect(performance.now() - started).toBeLessThan(1_000);
    });

    test("a legacy XLS gives its own reason", () => {
        const xls = bytesOf(Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, ...new Uint8Array(504)]));

        expect(readContainer("excel", "samples.xls", xls)).toEqual({ fields: {}, unavailable: "a legacy XLS workbook has no part that the host reads" });
    });

    test("a zip with no workbook gives the part count and a reason", () => {
        expect(readContainer("excel", "x.xlsx", zipOf({ "a.txt": "a" }))).toEqual({
            fields: { parts: 1 },
            unavailable: "the workbook has no readable xl/workbook.xml",
        });
    });
});
