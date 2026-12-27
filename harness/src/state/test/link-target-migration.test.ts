/**
 * The migration that keeps the target of a link (`20261226200000_keep_the_target_of_a_link`), run on rows that the
 * earlier release wrote.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { Pool } from "pg";

import { newDatabase, type OwnDatabase } from "../../__tests__/setup/own-database.js";
import { migrateTo } from "./migration-replay.js";

const PREVIOUS = "20261226090000_drop_the_guidance_corpus";
const MIGRATION = "20261226200000_keep_the_target_of_a_link";

let database: OwnDatabase;
let pool: Pool;

beforeEach(async () => {
    database = await newDatabase();
    pool = database.pool;
    await migrateTo(pool, PREVIOUS);
});

afterEach(async () => {
    await database.drop();
});

async function items(): Promise<Record<string, unknown>[]> {
    return (await pool.query<Record<string, unknown>>("SELECT * FROM cortex_items ORDER BY owner_id, path")).rows;
}

describe("the migration of the target of a link", () => {
    it("keeps each item of an earlier database as it is, with no target", async () => {
        await pool.query("INSERT INTO cortex_index_root_profiles (index_root_id, status) VALUES ('root', 'pending')");
        await pool.query(
            `INSERT INTO cortex_items (owner_kind, owner_id, path, origin, shape, size_bytes, hash, run_id, step_id, step_title, role, artifact_type)
             VALUES ('analysis', 'a1', 'runs/r1/s1/work/results.csv', 'step', 'file', 10, 'sha256:h', 'r1', 's1', 'DE', 'output', 'output')`,
        );
        await pool.query(
            `INSERT INTO cortex_items (owner_kind, owner_id, path, origin, shape, size_bytes, version, modified_at)
             VALUES ('index_root', 'root', 'raw/a.fastq', 'listed', 'file', 3, 'v1', now())`,
        );
        const before = await items();

        await migrateTo(pool, MIGRATION);

        expect(await items()).toStrictEqual(before.map((row) => ({ ...row, link_target: null })));
    });

    it("refuses a target on an item that no step wrote", async () => {
        await migrateTo(pool, MIGRATION);

        const session = pool.query(
            `INSERT INTO cortex_items (owner_kind, owner_id, path, origin, shape, size_bytes, hash, thread_id, link_target)
             VALUES ('analysis', 'a1', 'conversation-sessions/t1/x.csv', 'thread', 'file', 1, 'sha256:s', 't1', 'runs/r1/s1/work/results.csv')`,
        );

        await expect(session).rejects.toMatchObject({ code: "23514", constraint: "cortex_items_link_target_check" });
    });

    const stepRow = (shape: "file" | "zarr", linkTarget: string): Promise<unknown> =>
        pool.query(
            `INSERT INTO cortex_items (owner_kind, owner_id, path, origin, shape, members, size_bytes, hash, run_id, step_id, step_title, role, artifact_type, link_target)
             VALUES ('analysis', 'a1', 'runs/r1/s1/work/latest', 'step', $1, $2, 1, 'sha256:h', 'r1', 's1', 'DE', 'output', 'output', $3)`,
            [shape, shape === "file" ? null : 3, linkTarget],
        );

    it("refuses a target on a folder dataset of a step", async () => {
        await migrateTo(pool, MIGRATION);

        await expect(stepRow("zarr", "runs/r1/s1/work/cells.zarr")).rejects.toMatchObject({ code: "23514", constraint: "cortex_items_link_target_check" });
    });

    it("refuses a target that breaks the rule of the path of an item", async () => {
        await migrateTo(pool, MIGRATION);

        for (const target of ["a\u0007b", "a\u202eb", "a\\b", "../x", "/x", "a//b", "a/", "", "é".repeat(512) + "x"]) {
            await expect(stepRow("file", target)).rejects.toMatchObject({ code: "23514", constraint: "cortex_items_link_target_check" });
        }
        await stepRow("file", "é".repeat(512));
    });
});
