/**
 * The start of a delimited text file as a table.
 *
 * Each reader of a prefix (the header readout, the values of a column, the column names of a search row) takes the
 * delimiter, the header, and the records from here, thus they name the same columns of one file.
 */

import { delimitedRecords } from "../lib/delimited.js";

/** Cap on the text window that a reader inspects, whether decompressed or raw. */
export const READOUT_TEXT_BYTES = 262_144;

/** The text at the start of a file. `cut` says that the file goes on after it. */
export type TextPrefix = { readonly text: string; readonly cut: boolean };

/** The bounded text of `bytes` with no byte order mark, or `undefined` for binary content. `more` says that the file has bytes after `bytes`. */
export function textPrefix(bytes: Uint8Array, more: boolean): TextPrefix | undefined {
    const window = bytes.subarray(0, READOUT_TEXT_BYTES);
    if (window.includes(0)) return undefined;
    return { text: new TextDecoder().decode(window), cut: more || bytes.length > window.length };
}

export type Delimiter = {
    readonly char: string;
    readonly name: string;
    /** The formats whose names state this delimiter. */ readonly formats?: readonly string[];
};

const DELIMITERS: readonly Delimiter[] = [
    { char: ",", name: "comma", formats: ["csv"] },
    { char: "\t", name: "tab", formats: ["tsv", "maf"] },
    { char: ";", name: "semicolon" },
    { char: "|", name: "pipe" },
];

/** Whether the name of a format says that its files are delimited tables. */
export function isDelimitedFormat(format: string | undefined): boolean {
    return format !== undefined && DELIMITERS.some(({ formats }) => formats?.includes(format));
}

export type DelimitedTable = {
    readonly delimiter: Delimiter;
    /** The lines with a hash above the header. */
    readonly commentLines: number;
    /** The trimmed names. When the prefix ends inside the header, only the names before the cut. */
    readonly header: readonly string[];
    /**
     * The trimmed records below the header, with no empty line and no record that the prefix cuts. `undefined` when the
     * quotes break or a record has another width than the header: then no value belongs to a column for sure.
     */
    readonly records: readonly (readonly string[])[] | undefined;
};

/** The table at the start of a text, or `undefined` for a text that is no table. */
export function delimitedTable({ text, cut }: TextPrefix, format: string): DelimitedTable | undefined {
    let [commentLines, marked]: [number, string | undefined] = [0, undefined];
    const above = hashLines(text);
    let next = above.next();
    for (; next.done !== true; next = above.next()) [commentLines, marked] = [commentLines + 1, next.value.line];
    const body = text.slice(next.value);
    const delimiter = delimiterOf(body, format);
    if (delimiter === undefined) return undefined;

    const rows: string[][] = [];
    let broken = false;
    for (const record of delimitedRecords(body, delimiter.char)) {
        if (record === undefined) broken = true;
        else rows.push(record.map((cell) => cell.trim()));
    }
    // A cut inside quotes breaks them, and the parser then gives no record for it. Each other cut leaves a part of a record.
    const part = cut && !broken && !body.endsWith("\n") && !body.endsWith("\r") ? rows.pop() : undefined;
    const [first, ...below] = rows.filter((row) => row.length > 1 || row[0] !== "");
    const names = first ?? part?.slice(0, -1) ?? [];
    if (names.length === 0) return undefined;

    const markedNames = marked === undefined ? undefined : hashHeaderOf(marked, delimiter, names.length);
    const header = markedNames ?? names;
    const records = markedNames === undefined || first === undefined ? below : [first, ...below];
    const whole = (cut || !broken) && records.every((record) => record.length === header.length);
    return { delimiter, commentLines: commentLines - (markedNames === undefined ? 0 : 1), header, records: whole ? records : undefined };
}

/** Each line with a hash at the start of a text, with its place. The return value is the place of the text below them. Empty lines between them belong to neither. */
function* hashLines(text: string): Generator<{ readonly line: string; readonly start: number }, number> {
    let start = 0;
    while (start < text.length) {
        let end = start;
        while (end < text.length && text[end] !== "\n" && text[end] !== "\r") end++;
        const line = text.slice(start, end);
        if (line.startsWith("#")) yield { line, start };
        else if (line !== "") break;
        start = end + 1;
    }
    return start;
}

/**
 * The places of the header line and of the first line with no hash, for a reader of the whole table. The lines with a hash
 * right above that line belong to the table when they have as many cells: `numpy.savetxt` writes its header as `# a,b`,
 * and a name of a first row can start with a hash too. A line whose quote is broken counts its delimiters, thus a broken row
 * stays in the table, where the reader refuses it.
 */
export function tableStart(text: string, delimiter: string): { readonly header: number; readonly body: number } {
    const widthOf = (part: string): number | undefined => {
        const [first] = delimitedRecords(part, delimiter);
        return first?.length;
    };
    let run: { readonly start: number; readonly width: number } | undefined;
    const lines = hashLines(text);
    let next = lines.next();
    while (next.done !== true) {
        const width = widthOf(next.value.line) ?? next.value.line.split(delimiter).length;
        if (run === undefined || run.width !== width) run = { start: next.value.start, width };
        next = lines.next();
    }
    const body = next.value;
    const width = widthOf(text.slice(body));
    return { header: run !== undefined && (width === undefined || width === run.width) ? run.start : body, body };
}

/** The names of a header that starts with a hash, for example `#chrom`. A hash before a space or a hash opens a comment. */
function hashHeaderOf(line: string, delimiter: Delimiter, width: number): string[] | undefined {
    if (width < 2 || line.startsWith("##") || line.charAt(1).trim() === "") return undefined;
    const [cells] = delimitedRecords(line, delimiter.char);
    return cells?.length === width ? cells.map((cell) => cell.trim()) : undefined;
}

/**
 * The delimiter that the format states, when it splits the first record. Else the one that splits it into the most
 * cells: a file named `.csv` can hold semicolons. Else the stated one again, for a table of one column.
 */
function delimiterOf(body: string, format: string): Delimiter | undefined {
    const widthOf = ({ char }: Delimiter): number => {
        const [first] = delimitedRecords(body, char);
        return first?.length ?? 0;
    };
    const stated = DELIMITERS.find(({ formats }) => formats?.includes(format));
    if (stated !== undefined && widthOf(stated) > 1) return stated;
    let best: { readonly delimiter: Delimiter; readonly width: number } | undefined;
    for (const delimiter of DELIMITERS) {
        const width = widthOf(delimiter);
        if (width > (best?.width ?? 1)) best = { delimiter, width };
    }
    return best?.delimiter ?? stated;
}
