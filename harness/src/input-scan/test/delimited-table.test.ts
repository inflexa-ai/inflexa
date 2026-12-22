import { describe, expect, it } from "bun:test";

import { delimitedTable, textPrefix, type DelimitedTable } from "../delimited-table.js";

function tableOf(bytes: Uint8Array, format: string, more: boolean): DelimitedTable | undefined {
    const prefix = textPrefix(bytes, more);
    return prefix === undefined ? undefined : delimitedTable(prefix, format);
}

const HEADER = ["id", "arm, site", "größe"];
const RECORDS = [
    ["1", 'high\ndose, "A"', "3"],
    ["#2", "low", ""],
    ["3", "ü", "4"],
];

const COMMENT = "\ufeff# made by hand";

/** The lines of the table: a cell with quotes, and a cell without them where the format permits it. */
function linesOf(delimiter: string): string[] {
    const quoted = (cell: string): string => `"${cell.replaceAll('"', '""')}"`;
    return [HEADER, ...RECORDS].map((record, row) =>
        record.map((cell, at) => ((row + at) % 2 === 0 || cell.includes(",") ? quoted(cell) : cell)).join(delimiter),
    );
}

describe("a table that the prefix cuts", () => {
    it.each([
        ["csv", ",", "\n"],
        ["csv", ",", "\r\n"],
        ["csv", ",", "\r"],
        ["tsv", "\t", "\n"],
    ])("holds each whole record and no other, at each cut of a %s with %j and %j", (format, delimiter, lineEnd) => {
        const lines = linesOf(delimiter);
        const bytes = Buffer.from([COMMENT, ...lines, ""].join(lineEnd));
        expect(tableOf(bytes, format, false)).toMatchObject({ commentLines: 1, header: HEADER, records: RECORDS });

        // The first character of a line end completes its record.
        const ends = lines.map((_, row) => Buffer.byteLength([COMMENT, ...lines.slice(0, row + 1)].join(lineEnd)) + 1);
        for (let length = 1; length <= bytes.length; length++) {
            const cut = tableOf(bytes.subarray(0, length), format, true);
            const complete = ends.filter((end) => end <= length).length;
            const header = cut?.header ?? [];
            expect({ length, header }).toEqual({ length, header: complete === 0 ? HEADER.slice(0, header.length) : HEADER });
            expect({ length, records: cut?.records ?? [] }).toEqual({ length, records: RECORDS.slice(0, Math.max(0, complete - 1)) });
        }
    });
});
