import { Database, type Statement } from "bun:sqlite";
import { type Result, err, ok } from "neverthrow";
import { env } from "../lib/env.ts";
import { getLogger } from "../lib/log.ts";
import { ensureDir } from "./util.ts";
import { migrations, runMigrations, supportedVersion } from "./primary_migrations.ts";
import type { DbError } from "./errors.ts";

/** The shared connection, and the prepared read of its schema version, which each call of {@link db} runs. */
type OpenDb = { readonly conn: Database; readonly version: Statement<{ v: number | null }, []> };

let _db: OpenDb | null = null;

/**
 * The shared connection to the database. Each call tests the schema version, because a newer CLI can migrate the
 * database while this process holds it open.
 */
export function db(): Result<Database, DbError> {
    if (_db) return stillSupported(_db);

    let conn: Database | undefined;
    try {
        ensureDir(env.dbPath);
        conn = new Database(env.dbPath);
        // The cleanup of the server holds the write lock for 4 to 10 ms for each MB of the database, and a write that gives up loses the
        // work of its process.
        conn.run("PRAGMA busy_timeout = 60000");
        // Before `journal_mode`, which writes the header of a database in a different mode.
        const supported = supportedVersion(conn, migrations);
        if (supported.isErr()) {
            closeUnchanged(conn);
            return err(supported.error);
        }
        conn.run("PRAGMA journal_mode = WAL");
        conn.run("PRAGMA synchronous = NORMAL");
        // Else macOS can write a restarted WAL before the pages of the old one, and a commit that `flushCommits` wrote to the disk goes away.
        conn.run("PRAGMA checkpoint_fullfsync = ON");
        conn.run("PRAGMA cache_size = -64000");
        conn.run("PRAGMA foreign_keys = ON");
        const migrated = runMigrations(conn, migrations);
        if (migrated.isErr()) {
            closeUnchanged(conn);
            return err(migrated.error);
        }
        _db = { conn, version: conn.prepare("SELECT MAX(version) AS v FROM _migrations") };
        return ok(conn);
    } catch (cause) {
        if (conn !== undefined) closeUnchanged(conn);
        return err({ type: "connection_failed", cause });
    }
}

/** The connection of `open` while its database is at a version that this CLI supports. */
function stillSupported({ conn, version }: OpenDb): Result<Database, DbError> {
    try {
        return supportedVersion(conn, migrations, version.get()?.v ?? 0).map(() => conn);
    } catch (cause) {
        return err({ type: "query_failed", op: "read the schema version", cause });
    }
}

/**
 * Closes `conn` and leaves the bytes of its database file as they are. The last connection that closes moves a WAL that
 * a crash left into the database file, and Bun closes an open connection at the exit too. A read-only connection
 * cannot do that move, thus it must be the last one. It opens after `conn`, because it cannot make a `-wal` file.
 */
function closeUnchanged(conn: Database): void {
    let last: Database | undefined;
    try {
        last = new Database(conn.filename, { readonly: true });
        last.run("PRAGMA busy_timeout = 5000");
        // The first read joins the WAL. Before it, `conn` is still the last connection.
        last.query("SELECT 1 FROM sqlite_master").get();
    } catch (cause) {
        // The caller has an error for the person already, and this one must not replace it.
        getLogger("db").warn({ err: cause }, "a refused database closes with no second connection, thus its WAL can move into its file");
    }
    conn.close();
    last?.close();
}

/**
 * Closes and forgets the shared connection so the next {@link db} call reopens (and re-migrates) a
 * fresh database. Exists solely for the test harness, which resets the singleton between integration
 * tests (src/test_support/db.ts). Production never closes it: the CLI is short-lived and the OS
 * reclaims the handle on exit, so shutdown.ts deliberately doesn't bother.
 */
export function closeDb(): void {
    _db?.version.finalize();
    _db?.conn.close();
    _db = null;
}
