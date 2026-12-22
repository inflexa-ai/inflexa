/**
 * A released migration is immutable and runs on the names that it made. On the final schema, a replay of the source
 * migrations adds `source_id` again beside `index_root_id`, or makes an index whose name the rename took. Thus each
 * helper reverses only the rename of the sources to index roots before the replay, and the replay runs the rename again.
 *
 * The reverse takes a lock only on a table that it renames. On a schema that has the names of the sources, a repeat
 * takes no lock on a state table, thus a test can hold such a lock, or try the replay again after a lock timeout.
 */

import { Kysely, PostgresDialect } from "kysely";
import type { Pool } from "pg";

import { forgetMigrations } from "../../__tests__/setup/postgres.js";
import { renameSourcesToIndexRoots } from "../migrations/20261217130000_rename_sources_to_index_roots.js";

const RENAME_MIGRATION = "20261217130000_rename_sources_to_index_roots";

export async function renameIndexRootsBack(pool: Pool): Promise<void> {
    if (renameSourcesToIndexRoots.down === undefined) throw new Error("the rename of the sources to index roots has no down");
    const db = new Kysely<unknown>({
        dialect: new PostgresDialect({ pool: { connect: () => pool.connect(), end: () => Promise.resolve(), options: pool.options } }),
    });
    try {
        await renameSourcesToIndexRoots.down(db);
    } finally {
        await db.destroy();
    }
}

export async function forgetMigrationsForReplay(pool: Pool): Promise<void> {
    await renameIndexRootsBack(pool);
    await forgetMigrations(pool);
}

/** Forget the record of the migration `name` and of each later one, thus the next `initCortexState` runs them again. */
export async function forgetMigrationsFrom(pool: Pool, name: string): Promise<void> {
    // A replay from a later migration does not run the rename again, thus its tables keep the names of the index roots.
    if (name <= RENAME_MIGRATION) await renameIndexRootsBack(pool);
    // The migrator refuses a history in which a recorded migration sorts after an unrecorded one, thus each later record goes too.
    await pool.query("DELETE FROM cortex_migration WHERE name >= $1", [name]);
}
