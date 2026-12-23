import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { Pool } from "pg";

import { newDatabase, type OwnDatabase } from "../../__tests__/setup/own-database.js";
import { migrateTo } from "./migration-replay.js";

const PREVIOUS = "20261223150000_drop_the_thread_index_of_the_tool_outputs";
const MIGRATION = "20261224140000_give_a_note_a_title";

let database: OwnDatabase;
let pool: Pool;

beforeEach(async () => {
    database = await newDatabase();
    pool = database.pool;
});

afterEach(async () => {
    await database.drop();
});

async function seedANoteOfEachTarget(): Promise<void> {
    await pool.query("INSERT INTO cortex_index_root_profiles (index_root_id, status) VALUES ('r1', 'pending')");
    await pool.query(
        `INSERT INTO cortex_items (owner_id, owner_kind, path, origin, shape, size_bytes, version, modified_at)
         SELECT o.id, o.kind, p.path, 'listed', 'file', 1, 'v1', now()
           FROM (VALUES ('a1', 'analysis'), ('r1', 'index_root')) AS o(id, kind)
          CROSS JOIN (VALUES ('data/a.csv'), ('data/summary.md')) AS p(path)`,
    );
    await pool.query(
        `INSERT INTO cortex_file_notes (owner_id, owner_kind, target, key, words, kind, watch_out, name, pattern, files, seen_in, embedding)
         SELECT o.id, o.kind, n.target, n.key, n.words, n.kind, n.watch_out, n.name, n.pattern, n.files, n.seen_in::jsonb, n.embedding::vector
           FROM (VALUES ('a1', 'analysis'), ('r1', 'index_root')) AS o(id, kind)
          CROSS JOIN (VALUES
                ('item', 'data/a.csv', 'the counts', 'result-table', 'raw', NULL, NULL, NULL::int, NULL, '[1,0]'),
                ('text', 'data/summary.md', 'the summary', NULL, NULL, NULL, NULL, NULL, NULL, NULL),
                ('group', 'g1', 'the plots', 'figure', NULL, 'Plots', '*.png', 3, NULL, NULL),
                ('dimension', 'd1', NULL, NULL, NULL, 'Donor', NULL, NULL, '[]', NULL)
              ) AS n(target, key, words, kind, watch_out, name, pattern, files, seen_in, embedding)`,
    );
}

async function notes(): Promise<Record<string, unknown>[]> {
    return (await pool.query<Record<string, unknown>>("SELECT * FROM cortex_file_notes ORDER BY owner_id, target, key")).rows;
}

describe("the migration that gives a note a title", () => {
    it("keeps each note of each target, with no title", async () => {
        await migrateTo(pool, PREVIOUS);
        await seedANoteOfEachTarget();
        const before = await notes();
        expect(before).toHaveLength(8);

        await migrateTo(pool, MIGRATION);

        expect(await notes()).toStrictEqual(before.map((note) => ({ ...note, title: null })));
    });
});
