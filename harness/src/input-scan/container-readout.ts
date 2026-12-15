/**
 * Header readouts of the containers that a bounded read reaches: a DOCX or an XLSX document under a byte cap. They run
 * in a decode worker (`workspace/decode-tasks.ts`), never on the main thread, because each one parses untrusted bytes.
 * The caller reads the bytes; each function here is pure over them.
 *
 * The heap limit of a worker does not bound a typed array. Thus only a parser whose typed arrays the read bounds is
 * here: the zip output of an entry is allocated at its declared size, under a cap. A PDF stream is not, and it decodes
 * in the sandbox. A Parquet file reads on the table decode of `read_table` (`enrich.ts`).
 */

import { listArchive, readArchiveEntry, type EntryRefusal } from "../tools/script/archive.js";
import { joinKeys, type PrefixReadout } from "./readout.js";

export type HostContainerFormat = "docx" | "excel";

const HOST_CONTAINER_FORMATS: ReadonlySet<string> = new Set<HostContainerFormat>(["docx", "excel"]);

export function isHostContainerFormat(format: string): format is HostContainerFormat {
    return HOST_CONTAINER_FORMATS.has(format);
}

/** The cap of a document that the readout reads whole. A larger document is not read. */
export const DOCUMENT_READOUT_BYTES = 32 * 1024 * 1024;

/** The cap of the declared size of one zip entry that a readout opens. */
export const ZIP_PART_READOUT_BYTES = 1024 * 1024;

/** The readout of one container from the whole bytes of the document. */
export function readContainer(format: HostContainerFormat, path: string, bytes: ArrayBuffer): PrefixReadout {
    switch (format) {
        case "docx":
            return docxFields(path, Buffer.from(bytes));
        case "excel":
            return excelFields(path, Buffer.from(bytes));
        default: {
            const unhandled: never = format;
            throw new Error(`unhandled container format: ${String(unhandled)}`);
        }
    }
}

// oxlint-disable-next-line eslint-js/no-restricted-syntax -- a count element of docProps/app.xml: `<Pages>12</Pages>`.
const APP_COUNT = /<(Pages|Words)>(\d+)<\/\1>/g;

function docxFields(path: string, bytes: Buffer): PrefixReadout {
    const parts = listArchive("zip", path, bytes);
    if (parts.isErr()) return { fields: {}, unavailable: zipReason(parts.error) };
    const fields: PrefixReadout["fields"] = { parts: parts.value.length };
    const app = readArchiveEntry("zip", path, bytes, "docProps/app.xml", ZIP_PART_READOUT_BYTES);
    if (app.isOk()) {
        for (const [, tag, count] of app.value.toString("utf8").matchAll(APP_COUNT)) {
            if (tag !== undefined && count !== undefined) fields[tag.toLowerCase()] = Number(count);
        }
    }
    return { fields };
}

/** The longest `<sheet>` tag whose name the readout reads. */
const MAX_SHEET_TAG_CHARS = 4096;

// oxlint-disable-next-line eslint-js/no-restricted-syntax -- the name attribute inside one sheet tag of at most 4096 characters.
const NAME_ATTRIBUTE = /\bname="([^"]*)"/;

/**
 * The names of the `<sheet>` tags of xl/workbook.xml, in one pass: each tag ends at its first `>`, and the scan
 * continues after it. A regular expression over the whole text rescans to the end from each `<sheet` with no `>`.
 */
function sheetNames(xml: string): string[] {
    const names: string[] = [];
    for (let at = xml.indexOf("<sheet"); at !== -1;) {
        const end = xml.indexOf(">", at);
        if (end === -1) break;
        const tag = xml.slice(at, end + 1);
        const next = tag.charAt("<sheet".length);
        if ((next === " " || next === "/" || next === "\t" || next === "\n" || next === "\r") && tag.length <= MAX_SHEET_TAG_CHARS) {
            names.push(NAME_ATTRIBUTE.exec(tag)?.[1] ?? "");
        }
        at = xml.indexOf("<sheet", end);
    }
    return names;
}

/** The magic of a legacy OLE2 workbook (`.xls`), which holds no zip. */
const OLE2_MAGIC = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);

function excelFields(path: string, bytes: Buffer): PrefixReadout {
    if (bytes.subarray(0, OLE2_MAGIC.length).equals(OLE2_MAGIC)) return { fields: {}, unavailable: "a legacy XLS workbook has no part that the host reads" };
    const parts = listArchive("zip", path, bytes);
    if (parts.isErr()) return { fields: {}, unavailable: zipReason(parts.error) };
    const workbook = readArchiveEntry("zip", path, bytes, "xl/workbook.xml", ZIP_PART_READOUT_BYTES);
    if (workbook.isErr()) return { fields: { parts: parts.value.length }, unavailable: "the workbook has no readable xl/workbook.xml" };
    const sheets = sheetNames(workbook.value.toString("utf8"));
    return { fields: { sheetCount: sheets.length, sheets: joinKeys(sheets) } };
}

function zipReason(refusal: EntryRefusal): string {
    return refusal.kind === "unparsable" ? `the document is not a readable zip: ${refusal.detail}` : "the document is not a readable zip";
}
