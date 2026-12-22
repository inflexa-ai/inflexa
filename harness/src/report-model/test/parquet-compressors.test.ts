import { describe, expect, test } from "bun:test";
import { brotliCompressSync, gzipSync, zstdCompressSync } from "node:zlib";

import { PARQUET_COMPRESSORS, PARQUET_PAGE_CAP_BYTES } from "../parquet-compressors.js";

const TEXT = new TextEncoder().encode("TP53");

/** One page of `TP53` in each codec. The snappy page is its length, a literal tag of 4 bytes, and the bytes. */
const PAGES = {
    SNAPPY: Uint8Array.from([4, 3 << 2, ...TEXT]),
    GZIP: gzipSync(TEXT),
    BROTLI: brotliCompressSync(TEXT),
    ZSTD: zstdCompressSync(TEXT),
};

describe.each(["SNAPPY", "GZIP", "BROTLI", "ZSTD"] as const)("a parquet page with %s", (codec) => {
    test("decompresses at its declared size", () => {
        expect(Buffer.from(PARQUET_COMPRESSORS[codec](PAGES[codec], TEXT.length)).toString()).toBe("TP53");
    });

    test.each([Number.NaN, -1, 1.5, PARQUET_PAGE_CAP_BYTES + 1])("does not decompress when it declares %p bytes", (declared) => {
        expect(() => PARQUET_COMPRESSORS[codec](PAGES[codec], declared)).toThrow(`a parquet page declares ${String(declared)} bytes`);
    });
});

test.each(["GZIP", "BROTLI", "ZSTD"] as const)("a %s page at the cap decompresses", (codec) => {
    expect(Buffer.from(PARQUET_COMPRESSORS[codec](PAGES[codec], PARQUET_PAGE_CAP_BYTES)).toString()).toBe("TP53");
});
