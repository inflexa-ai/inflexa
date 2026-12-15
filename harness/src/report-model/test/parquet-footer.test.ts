import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";

import { parquetFooterFits } from "../parquet-footer.js";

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
