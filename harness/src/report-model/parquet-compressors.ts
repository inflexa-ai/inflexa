/** The decompressors of the pages of a Parquet file, each with one limit on the size of a page. */

import { brotliDecompressSync, gunzipSync, zstdDecompressSync } from "node:zlib";

import { snappyUncompress, type Compressors } from "hyparquet";

/** The largest page that decompresses. Writers cut a page near 1 MiB, and only a very long cell makes a larger one. */
export const PARQUET_PAGE_CAP_BYTES = 64 * 1024 * 1024;

/**
 * The size that the header of a page declares, when it is a size in the cap. A crafted header can declare any size or
 * none, and `node:zlib` takes `NaN` as no limit.
 */
function pageSize(declared: number): number {
    if (!Number.isSafeInteger(declared) || declared < 0 || declared > PARQUET_PAGE_CAP_BYTES)
        throw new Error(`a parquet page declares ${String(declared)} bytes`);
    return declared;
}

/** The output limit of `node:zlib`, which refuses 0. */
function limit(declared: number): { maxOutputLength: number } {
    return { maxOutputLength: Math.max(pageSize(declared), 1) };
}

/** Snappy is here because the reader allocates each declared size when it decompresses a page itself. */
export const PARQUET_COMPRESSORS = {
    SNAPPY: (page, declared) => {
        const out = new Uint8Array(pageSize(declared));
        snappyUncompress(page, out);
        return out;
    },
    GZIP: (page, declared) => gunzipSync(page, limit(declared)),
    BROTLI: (page, declared) => brotliDecompressSync(page, limit(declared)),
    ZSTD: (page, declared) => zstdDecompressSync(page, limit(declared)),
} satisfies Compressors;
