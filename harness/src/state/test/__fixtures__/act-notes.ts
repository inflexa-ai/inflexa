import { errAsync, type ResultAsync } from "neverthrow";
import type { Pool } from "pg";

import { tryMutation, type DbError, type TransactionQuerier } from "../../../lib/db-result.js";

/** The table `notes`, for a function that an act runs in its transaction. */
export async function makeNotes(pool: Pool): Promise<void> {
    await pool.query("CREATE TABLE notes (seq BIGSERIAL, note TEXT NOT NULL)");
}

export function writeNote(client: TransactionQuerier, note: string): ResultAsync<void, DbError> {
    return tryMutation("notes.write", async () => {
        await client.query("INSERT INTO notes (note) VALUES ($1)", [note]);
    });
}

export const REFUSED: DbError = { type: "mutation_failed", op: "notes.refused", cause: new Error("refused") };

/** Write a note, then fail with {@link REFUSED}. */
export function writeNoteAndFail(client: TransactionQuerier, note: string): ResultAsync<void, DbError> {
    return writeNote(client, note).andThen(() => errAsync(REFUSED));
}

/** The committed notes, in the order of their writes. */
export async function notesOf(pool: Pool): Promise<string[]> {
    const { rows } = await pool.query<{ note: string }>("SELECT note FROM notes ORDER BY seq");
    return rows.map((row) => row.note);
}

export async function countOf(pool: Pool, table: string): Promise<number> {
    const { rows } = await pool.query<{ count: number }>(`SELECT count(*)::int AS count FROM ${table}`);
    return rows[0]?.count ?? 0;
}

/** How many transactions wrote the current rows of the tables. The rows after a savepoint count as those of another transaction. */
export async function transactionsOf(pool: Pool, tables: readonly string[]): Promise<number> {
    return countOf(pool, `(SELECT DISTINCT xmin::text FROM (${tables.map((table) => `SELECT xmin FROM ${table}`).join(" UNION ALL ")}) AS written) AS writers`);
}

/** Make the commit fail for each transaction that adds or changes a row of the table. No statement before it fails. */
export async function refuseCommits(pool: Pool, table: string): Promise<void> {
    await pool.query("CREATE FUNCTION refuse_commit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'refused at the commit'; END $$");
    await pool.query(
        `CREATE CONSTRAINT TRIGGER refuse_commit AFTER INSERT OR UPDATE ON ${table}
         DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION refuse_commit()`,
    );
}
