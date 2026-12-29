import { Database } from "bun:sqlite";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { migrations, runMigrations } from "../db/primary_migrations.ts";

/** The schema version of this CLI. */
export const NEWEST_VERSION = Math.max(...migrations.map((m) => m.version));

/** Records `version` in `conn`, as the migration of a newer CLI does. */
export function recordVersion(conn: Database, version: number): void {
    conn.query("INSERT INTO _migrations (version, applied_at) VALUES (?, 1)").run(version);
}

/**
 * Puts a database at `version` at `path`. In the WAL mode its last commits are only in the `-wal` file, as a crash
 * leaves them: the files are copied while their writer is open, because a close moves the WAL into the database.
 */
export function placeDatabase(path: string, version: number, journalMode: "WAL" | "DELETE" = "WAL"): void {
    mkdirSync(dirname(path), { recursive: true });
    const dir = mkdtempSync(join(tmpdir(), "inflexa-schema-"));
    const source = join(dir, "source.db");
    const conn = new Database(source);
    try {
        // Else each commit of a migration waits for the disk, which is slow on Windows.
        conn.run("PRAGMA synchronous = OFF");
        conn.run(`PRAGMA journal_mode = ${journalMode}`);
        runMigrations(
            conn,
            migrations.filter((m) => m.version <= version),
        )._unsafeUnwrap();
        if (version > NEWEST_VERSION) recordVersion(conn, version);
        copyFileSync(source, path);
        if (journalMode === "WAL") copyFileSync(`${source}-wal`, `${path}-wal`);
    } finally {
        conn.close();
        rmSync(dir, { recursive: true, force: true });
    }
}

/** The bytes of the database file at `path` and of its WAL. */
export function databaseBytes(path: string): { file: string; wal: string | null } {
    const wal = `${path}-wal`;
    return { file: readFileSync(path).toString("base64"), wal: existsSync(wal) ? readFileSync(wal).toString("base64") : null };
}
