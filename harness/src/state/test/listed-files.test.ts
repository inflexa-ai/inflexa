/** The listed files: what a written row takes from the row or the output of its key. */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { Pool } from "pg";

import { withSchema } from "../../__tests__/setup/postgres.js";
import { ensureIndexRootRow } from "../index-root-profiles.js";
import { initCortexState } from "../init.js";
import { upsertListedFiles, type ListedFile } from "../listed-files.js";

let pool: Pool;
let drop: () => Promise<void>;

beforeEach(async () => {
    ({ pool, drop } = await withSchema("listed_files"));
    await initCortexState(pool);
    (await ensureIndexRootRow(pool, "src1"))._unsafeUnwrap();
    (await ensureIndexRootRow(pool, "src2"))._unsafeUnwrap();
});

afterEach(async () => {
    await drop();
});

function listed(path: string, fileKey: string | null, version: string, columns: string[] | null = null): ListedFile {
    return { kind: "file", path, sizeBytes: 1, format: null, columns, version, modifiedAt: "2026-12-01T00:00:00.000Z", fileKey };
}

async function look(indexRootId: string, ...files: ListedFile[]): Promise<void> {
    (await upsertListedFiles(pool, indexRootId, files))._unsafeUnwrap();
}

async function columnsOf(indexRootId: string): Promise<unknown[]> {
    const { rows } = await pool.query<{ path: string; columns: string[] | null }>(
        "SELECT path, columns FROM cortex_listed_files WHERE index_root_id = $1 ORDER BY path",
        [indexRootId],
    );
    return rows;
}

describe("the columns of a moved file", () => {
    it("come from the listed row of its key and version, also when two files change places", async () => {
        await look("src1", listed("a.csv", "ka", "va", ["a"]), listed("b.csv", "kb", "vb", ["b"]));

        await look("src1", listed("a.csv", "kb", "vb"), listed("b.csv", "ka", "va"));
        await look("src2", listed("moved.csv", "ka", "va"), listed("new.csv", "ka", "another version"));

        expect(await columnsOf("src1")).toEqual([
            { path: "a.csv", columns: ["b"] },
            { path: "b.csv", columns: ["a"] },
        ]);
        expect(await columnsOf("src2")).toEqual([
            { path: "moved.csv", columns: ["a"] },
            { path: "new.csv", columns: null },
        ]);
    });

    it("come from the output whose stored copy it is", async () => {
        await pool.query(
            `INSERT INTO cortex_outputs (analysis_id, path, origin, shape, size_bytes, columns, hash, thread_id, file_key, stored_version)
             VALUES ('a1', 'x.csv', 'thread', 'file', 1, '{gene}', 'h', 't1', 'k1', 'v1')`,
        );

        await look("src1", listed("x.csv", "k1", "v1"), listed("y.csv", "k1", "v2"));

        expect(await columnsOf("src1")).toEqual([
            { path: "x.csv", columns: ["gene"] },
            { path: "y.csv", columns: null },
        ]);
    });
});
