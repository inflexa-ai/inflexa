import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";

import { deepParquet, parquetWithColumns } from "../../input-scan/__fixtures__/parquet.js";
import { MAX_COLUMN_NAMES, parquetColumns, parquetFooterFits } from "../parquet-footer.js";
import { decodeTable } from "../production-resolver.js";

const SAMPLE = await readFile(new URL("../__fixtures__/sample.parquet", import.meta.url));

/** A file of only the metadata `meta` and the Parquet trailer. */
function footer(meta: readonly number[]): Uint8Array {
    const file = new Uint8Array(meta.length + 8);
    file.set(meta);
    new DataView(file.buffer).setUint32(meta.length, meta.length, true);
    file.set([0x50, 0x41, 0x52, 0x31], meta.length + 4);
    return file;
}

function varint(value: number): number[] {
    const bytes: number[] = [];
    for (let v = value; v >= 0x80; v >>>= 7) bytes.push((v & 0x7f) | 0x80);
    bytes.push(value >>> (7 * bytes.length));
    return bytes;
}

describe("parquetFooterFits", () => {
    test("the metadata of a written file fits", () => {
        expect(parquetFooterFits(SAMPLE)).toBe(true);
    });

    test("a list that declares more structs than the bytes after it does not fit", () => {
        // Version 1, then a schema list that declares 1e9 structs.
        expect(parquetFooterFits(footer([0x15, 0x02, 0x19, 0xfc, 0x80, 0x94, 0xeb, 0xdc, 0x03]))).toBe(false);
    });

    test("nested lists that each fit the bytes after them, and together declare more elements than the bytes, do not fit", () => {
        // Each level is a field that holds a list of structs, and the first struct of each list holds the next level.
        const levels = 20;
        const length = 2 * levels + 8;
        const meta = Array.from({ length: levels }, (_, i) => [0x19, (Math.min(14, length - 2 * i - 2) << 4) | 0x0c]).flat();
        expect(parquetFooterFits(footer(meta))).toBe(false);
    });

    test("a list that declares as many elements as the bytes fits, and one more does not", () => {
        // 16 bytes of metadata and the trailer give 24 bytes. Each element reads one byte as an empty struct, the
        // trailer included, and the elements past the end read none.
        const list = (count: number): Uint8Array => footer([0x19, 0xfc, ...varint(count), ...Array<number>(13).fill(0)]);
        expect(parquetFooterFits(list(24))).toBe(true);
        expect(parquetFooterFits(list(25))).toBe(false);
    });

    test("lists of doubles, booleans, and integers, and a binary past 512 KiB, fit", () => {
        const doubles = [0x19, 0x27, ...Array<number>(16).fill(0)];
        const booleans = [0x19, 0x31, 1, 0, 1];
        const integers = [0x19, 0x26, 0x02, 0x80, 0x01];
        const binary = [0x18, ...varint(600 * 1024), ...Array<number>(600 * 1024).fill(0x61)];
        expect(parquetFooterFits(footer([...doubles, ...booleans, ...integers, ...binary, 0x00]))).toBe(true);
    });
});

describe("parquetColumns", () => {
    test("gives the columns and the row count that a read of the table gives", async () => {
        for (const name of ["sample", "wide-names", "big-page", "gzip", "zstd", "brotli", "lz4"]) {
            const file = await readFile(new URL(`../__fixtures__/${name}.parquet`, import.meta.url));
            const table = await decodeTable("parquet", file, { limit: 0, cellBudget: 1, numericText: false });
            expect(table.kind).toBe("rows");
            if (table.kind === "rows")
                expect(parquetColumns(file)).toEqual({ columns: table.columns, columnCount: table.columns.length, rowCount: table.totalRows });
        }
    });

    test("gives the top-level name of a nested column, and no name below it", () => {
        // The schema: a root of two columns, `s` with two leaves, and `t`.
        const name = (text: string): number[] => [0x48, text.length, ...Buffer.from(text)];
        const group = (text: string, children: number): number[] => [...name(text), 0x15, 2 * children, 0];
        const schema = [...group("r", 2), ...group("s", 2), ...name("a"), 0, ...name("b"), 0, ...name("t"), 0];
        expect(parquetColumns(footer([0x15, 2, 0x19, 0x5c, ...schema, 0x16, 0, 0]))).toEqual({ columns: ["s", "t"], columnCount: 2, rowCount: 0 });
        expect(parquetColumns(deepParquet(10_000, 100))).toEqual({ columns: ["g"], columnCount: 1, rowCount: 0 });
    });

    test("gives the first 10,000 names of a wider table, and the count of all its columns", () => {
        const names = Array.from({ length: MAX_COLUMN_NAMES + 1 }, (_, index) => `c${index}`);
        expect(parquetColumns(parquetWithColumns(names))).toEqual({ columns: names.slice(0, -1), columnCount: MAX_COLUMN_NAMES + 1, rowCount: 0 });
    });

    test("gives at most 256 KiB of names, and the count of all the columns", () => {
        const long = (letter: string): string => letter.repeat(128 * 1024);
        expect(parquetColumns(parquetWithColumns([long("a"), long("b"), "c"]))).toEqual({ columns: [long("a"), long("b")], columnCount: 3, rowCount: 0 });
        expect(parquetColumns(parquetWithColumns(["a".repeat(4 * 1024 * 1024), "b"]))).toEqual({ columns: [], columnCount: 2, rowCount: 0 });
    });

    test("counts more rows than 32 bits hold, and refuses a negative count and a count past the safe integers", () => {
        /** A footer with no column whose row count is the varint of `encoded`. */
        const rows = (encoded: bigint): Uint8Array => {
            const bytes: number[] = [];
            for (let left = encoded; ; left >>= 7n) {
                if (left < 128n) {
                    bytes.push(Number(left));
                    break;
                }
                bytes.push(Number(left & 127n) + 128);
            }
            return footer([0x15, 2, 0x19, 0x1c, 0x48, 1, 0x72, 0x15, 0, 0, 0x16, ...bytes, 0]);
        };
        const most = BigInt(Number.MAX_SAFE_INTEGER);

        expect(parquetColumns(rows(10_000_000_000n))?.rowCount).toBe(5_000_000_000);
        expect(parquetColumns(rows(most * 2n))?.rowCount).toBe(Number.MAX_SAFE_INTEGER);
        expect(parquetColumns(rows((most + 1n) * 2n))).toBeUndefined();
        expect(parquetColumns(rows(1n))).toBeUndefined();
        expect(parquetColumns(rows(2n ** 53n + 1n))).toBeUndefined();
        expect(parquetColumns(rows(2n ** 64n - 1n))).toBeUndefined();
        expect(parquetColumns(rows(2n ** 80n))).toBeUndefined();
    });

    test("refuses an empty schema, and reads no byte of the trailer as metadata", () => {
        expect(parquetColumns(footer([0x15, 2, 0x19, 0x0c, 0x16, 0, 0]))).toBeUndefined();
        // The metadata ends inside the row count, whose next byte is the first byte of the trailer.
        expect(parquetColumns(footer([0x15, 2, 0x19, 0x1c, 0x48, 1, 0x72, 0x15, 0, 0, 0x16, 0x80]))).toBeUndefined();
        // The same metadata with its last byte, the end of the struct, and without it.
        expect(parquetColumns(footer([0x15, 2, 0x19, 0x1c, 0x48, 1, 0x72, 0x15, 0, 0, 0x16, 0, 0]))).toEqual({ columns: [], columnCount: 0, rowCount: 0 });
        expect(parquetColumns(footer([0x15, 2, 0x19, 0x1c, 0x48, 1, 0x72, 0x15, 0, 0, 0x16, 0]))).toBeUndefined();
    });

    test("refuses a file that is no Parquet, a cut footer, and a schema whose counts do not agree", () => {
        const whole = parquetWithColumns(["gene", "padj"]);
        const root = (children: number): number[] => [0x48, 1, 0x72, 0x15, 2 * children, 0];
        const table = (children: number, ...columns: number[]): Uint8Array =>
            footer([0x15, 2, 0x19, ((columns.length / 4 + 1) << 4) | 0x0c, ...root(children), ...columns, 0x16, 0, 0]);
        const leaf = [0x48, 1, 0x61, 0];

        expect(parquetColumns(table(1, ...leaf))).toEqual({ columns: ["a"], columnCount: 1, rowCount: 0 });
        expect(parquetColumns(table(2, ...leaf))).toBeUndefined();
        expect(parquetColumns(table(1, ...leaf, ...leaf))).toBeUndefined();
        expect(parquetColumns(Buffer.from("gene,padj\nTP53,0.01\n"))).toBeUndefined();
        expect(parquetColumns(new Uint8Array(0))).toBeUndefined();
        expect(parquetColumns(Buffer.concat([whole.subarray(0, 20), whole.subarray(-8)]))).toBeUndefined();
    });
});
