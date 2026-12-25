import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Pool } from "pg";

import { newDatabase, type OwnDatabase } from "../../__tests__/setup/own-database.js";
import { initCortexState } from "../init.js";
import { migrateTo } from "./migration-replay.js";

const PREVIOUS = "20261225180000_keep_the_names_of_the_slices";
const MIGRATION = "20261226090000_drop_the_guidance_corpus";

let database: OwnDatabase;
let pool: Pool;

beforeEach(async () => {
    database = await newDatabase();
    pool = database.pool;
});

afterEach(async () => {
    await database.drop();
});

/** The table of the corpus and each of its indexes. */
async function corpusRelations(): Promise<string[]> {
    const { rows } = await pool.query<{ relname: string }>(
        `SELECT relname FROM pg_class
          WHERE relnamespace = current_schema()::regnamespace AND relname LIKE '%cortex\\_regulatory\\_chunks%'
          ORDER BY relname COLLATE "C"`,
    );
    return rows.map((row) => row.relname);
}

async function profiles(): Promise<Record<string, unknown>[]> {
    return (await pool.query<Record<string, unknown>>("SELECT * FROM cortex_index_root_profiles")).rows;
}

describe("the migration that drops the guidance corpus", () => {
    it("drops the table with its rows and its indexes, and keeps the rows of another table", async () => {
        await migrateTo(pool, PREVIOUS);
        await pool.query(
            `INSERT INTO cortex_regulatory_chunks (source, doc_id, doc_title, doc_url, chunk_index, chunk_text, embedding)
             VALUES ('ICH', 'E9', 'A guidance', 'https://example.invalid/e9', 0, 'text', array_fill(1, ARRAY[1536])::vector)`,
        );
        await pool.query("INSERT INTO cortex_index_root_profiles (index_root_id, status) VALUES ('r1', 'pending')");
        const before = await profiles();
        expect(await corpusRelations()).toEqual([
            "cortex_regulatory_chunks",
            "cortex_regulatory_chunks_pkey",
            "idx_cortex_regulatory_chunks_embedding",
            "idx_cortex_regulatory_chunks_metadata",
            "idx_cortex_regulatory_chunks_source_doc",
        ]);

        await migrateTo(pool, MIGRATION);

        expect(await corpusRelations()).toEqual([]);
        expect(await profiles()).toStrictEqual(before);

        // A second run of the statement, on a schema that has no table of the corpus.
        // The migrator refuses a history in which a recorded migration sorts after an unrecorded one, thus each later record goes too.
        await pool.query("DELETE FROM cortex_migration WHERE name >= $1", [MIGRATION]);
        await migrateTo(pool, MIGRATION);
        expect(await corpusRelations()).toEqual([]);
        expect(await profiles()).toStrictEqual(before);
    });

    it("a new database: has no table of the corpus and no index of it", async () => {
        await initCortexState(pool);

        expect(await corpusRelations()).toEqual([]);
        // The query fails if the migrations made no state table.
        expect(await profiles()).toEqual([]);
    });

    it("keeps the table of a later schema of the search path, when the state schema does not hold one", async () => {
        await pool.query("CREATE SCHEMA state; CREATE SCHEMA other");
        // pg keeps the password of a pool as a property that a spread does not copy.
        const state = new Pool({ ...pool.options, password: pool.options.password, options: "-c search_path=state,other,public" });
        try {
            await migrateTo(state, PREVIOUS);
            await state.query("DROP TABLE state.cortex_regulatory_chunks");
            await state.query("CREATE TABLE other.cortex_regulatory_chunks (chunk_text TEXT NOT NULL)");
            await state.query("INSERT INTO other.cortex_regulatory_chunks (chunk_text) VALUES ('text')");

            await migrateTo(state, MIGRATION);

            expect((await state.query("SELECT chunk_text FROM other.cortex_regulatory_chunks")).rows).toEqual([{ chunk_text: "text" }]);
        } finally {
            await state.end();
        }
    });
});
