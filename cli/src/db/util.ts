import { Database, SQLiteError } from "bun:sqlite";
import { mkdirSync, statfsSync } from "node:fs";
import { dirname } from "node:path";
import { Result, ok, err } from "neverthrow";
import { PROJECT_REQUIRED_MESSAGE, type ConstraintKind, type DbError } from "./errors.ts";
import { db } from "./primary.ts";
import { syncFileResult } from "../lib/fs.ts";
import { getLogger } from "../lib/log.ts";
import { present } from "../lib/present.ts";

/** The time of a write after which it was a wait for the write lock. No write takes this long by itself. */
const LONG_WAIT_MS = 10_000;

/** How long the cleanup waits for another connection. The server gives no answer in that time, and a reader can stay with no end. */
const CLEANUP_WAIT_MS = 5_000;

/** Runs a read against the shared connection, wrapping a thrown error as `query_failed`. Absence is the callback's concern (it returns `null`), never an error here. */
export function tryQuery<T>(op: string, fn: (conn: Database) => T): Result<T, DbError> {
    try {
        return db().andThen((conn) => ok(fn(conn)));
    } catch (cause) {
        return err({ type: "query_failed", op, cause });
    }
}

/** Runs a write against the shared connection. A tripped DB constraint becomes a typed `constraint_violation`; any other throw is `mutation_failed`. */
export function tryMutation<T>(op: string, fn: (conn: Database) => T): Result<T, DbError> {
    try {
        return db().andThen((conn) => ok(warnAfterLongWait(op, conn, () => fn(conn))));
    } catch (cause) {
        return err(mutationError(op, cause));
    }
}

/**
 * Runs `write`, and logs a wait of more than {@link LONG_WAIT_MS}. The line comes after the wait, because SQLite waits in one call. A
 * write in a transaction gives no line, because the start of the transaction took the lock.
 */
function warnAfterLongWait<T>(op: string, conn: Database, write: () => T): T {
    const hasLock = conn.inTransaction;
    const started = Date.now();
    try {
        return write();
    } finally {
        const durationMs = Date.now() - started;
        if (!hasLock && durationMs > LONG_WAIT_MS) {
            getLogger("db").warn(
                { op, durationMs },
                "a write waited for the write lock of the database. Another Inflexa process (the server that removes deleted text, " +
                    "`inflexa setup`, or `inflexa store`) or another program that has the database file open can hold it",
            );
        }
    }
}

/**
 * Runs `fn`'s writes in one SQLite transaction: they commit together, or roll back together
 * if `fn` yields an `err`. Reach for this whenever a single logical change spans multiple
 * mutations (e.g. a message and its first part) so a mid-way failure can't leave a partial.
 *
 * The transaction is `IMMEDIATE`, because each `tryMutation` in it reads the schema version before it writes. SQLite does
 * not apply the busy timeout when a deferred transaction that read becomes a writer: the write fails at once.
 *
 * A trial gives the same answer, but it rolls back also after an `ok`. It does not run what a commit runs: the deferred foreign
 * keys, and the last writes to the disk.
 */
export function withTransaction<T>(op: string, fn: () => Result<T, DbError>, { isTrial = false }: { isTrial?: boolean } = {}): Result<T, DbError> {
    return db().andThen((conn) => {
        let value!: T;
        try {
            // bun's transaction() rolls back only when its callback throws, but our mutations
            // report failure by returning `err`. Bridge the two: re-throw the DbError (boxed in
            // TxAbort) to force the rollback, then unwrap it back into the Result in the catch.
            const tx = conn.transaction(() => {
                fn().match(
                    (v) => {
                        value = v;
                    },
                    (e) => {
                        throw new TxAbort(e);
                    },
                );
                if (isTrial) throw new TrialEnd();
            });
            warnAfterLongWait(op, conn, () => tx.immediate());
            return ok(value);
        } catch (cause) {
            if (cause instanceof TxAbort) return err(cause.dbError);
            if (cause instanceof TrialEnd) return ok(value);
            return err(mutationError(op, cause));
        }
    });
}

/**
 * The path of the `-wal` file of the main database. A database with no WAL throws, because no flush proves a commit in it, also
 * not a flush after the WAL is back: that commit is the delete of a journal. SQLite refuses the WAL on a file system with no
 * shared memory. In a write transaction the answer holds until the commit, because SQLite then refuses a change of the journal mode.
 */
export function walPathOf(conn: Database): string {
    const { file, mode } = mainFileOf(conn);
    if (mode !== "wal") throw new Error(`the database ${file} has the journal mode ${mode} and no WAL`);
    return `${file}-wal`;
}

/** The main database file and its journal mode. The path is the one of SQLite, because a `-wal` file is beside the target when the file is a link. */
function mainFileOf(conn: Database): { file: string; mode: string } {
    return present(
        conn
            .query<{ file: string; mode: string }, []>("SELECT file, journal_mode AS mode FROM pragma_database_list, pragma_journal_mode WHERE name = 'main'")
            .get(),
        "the main database",
    );
}

/**
 * Writes each commit so far to the disk, also the ones of another process. An `ok` says that a loss of power cannot take
 * them back. `synchronous = NORMAL` leaves the last commits in the cache of the system, and on macOS even
 * `synchronous = FULL` with `fullfsync = ON` leaves them in the cache of the drive: the SQLite of Apple makes only a barrier.
 */
export function flushCommits(op: string): Result<void, DbError> {
    return tryMutation(op, walPathOf).andThen((wal) => syncFileResult(wal, op).mapErr(({ cause }): DbError => ({ type: "mutation_failed", op, cause })));
}

/**
 * Removes the text of each earlier delete from the database file and from its `-wal` file. A delete leaves its text in the free
 * pages and in the free space of a page, and only a `VACUUM` writes each page again. The new pages go into the `-wal` file, thus the
 * checkpoint comes after it: it writes them over the old ones, and it cuts the `-wal` file, which has old pages too.
 *
 * The checkpoint before it stops the call while another connection holds the `-wal` file. A `VACUUM` would then add one more copy of
 * the database to that file at each call. A read that starts on an empty `-wal` file passes this look, thus one copy can stay.
 *
 * An error says that old text can be in the two files until the next call, for example because another connection reads for longer
 * than {@link CLEANUP_WAIT_MS}. The `VACUUM` holds the write lock for its full time, thus a write of another process waits, and it fails
 * after its busy timeout. The process does nothing else while the `VACUUM` runs.
 */
export function wipeDeletedText(op: string): Result<void, DbError> {
    return db().andThen((conn): Result<void, DbError> => {
        const { timeout } = present(conn.query<{ timeout: number }, []>("PRAGMA busy_timeout").get(), "the busy timeout");
        try {
            conn.run(`PRAGMA busy_timeout = ${Math.min(timeout, CLEANUP_WAIT_MS)}`);
            return cutWal(op, conn).andThen(() => {
                // After the cut, because the copy of a failed call can hold the space that the `VACUUM` needs.
                refuseFullDisk(conn);
                conn.run("VACUUM");
                return cutWal(op, conn);
            });
        } catch (cause) {
            return err(mutationError(op, cause));
        } finally {
            conn.run(`PRAGMA busy_timeout = ${timeout}`);
        }
    });
}

/** Moves the pages of the `-wal` file into the database file, and cuts the `-wal` file to 0 bytes. */
function cutWal(op: string, conn: Database): Result<void, DbError> {
    const { busy } = present(conn.query<{ busy: number }, []>("PRAGMA wal_checkpoint(TRUNCATE)").get(), "the result of the checkpoint");
    return busy === 0
        ? ok(undefined)
        : err({ type: "mutation_failed", op, cause: new Error("another connection reads or writes the database and holds the `-wal` file") });
}

/**
 * Throws when a `VACUUM` has no space, because SQLite finds a full disk only in the middle of its work: under the write lock, and
 * with a `-wal` file that takes the last free bytes. A `VACUUM` writes the pages in use two times: a temporary copy, then the `-wal`
 * file, with 24 bytes before each page. The copy has the mode 0600 and goes away at its close (`SQLITE_OPEN_DELETEONCLOSE` in os_unix.c).
 *
 * The temporary folder can be on another disk. Then this refuses a `VACUUM` that has the space, and SQLite finds that the other
 * disk is full.
 */
function refuseFullDisk(conn: Database): void {
    const { file } = mainFileOf(conn);
    const dir = dirname(file);
    const { pages, pageSize } = present(
        conn
            .query<{ pages: number; pageSize: number }, []>(
                "SELECT page_count - freelist_count AS pages, page_size AS pageSize FROM pragma_page_count, pragma_freelist_count, pragma_page_size",
            )
            .get(),
        "the size of the database",
    );
    const needed = pages * (2 * pageSize + 24);
    // A disk that does not tell its free space gives no limit: a full disk then fails the `VACUUM`.
    const free = Result.fromThrowable(() => statfsSync(dir))().match(
        ({ bavail, bsize }) => bavail * bsize,
        () => Infinity,
    );
    if (free < needed) throw new Error(`a \`VACUUM\` of ${file} needs ${needed} bytes of free space in ${dir}, and it has ${free} bytes`);
}

/** Boxes a mutation's `DbError` so it survives bun's throw-to-rollback and the original failure (not a generic wrap) reaches the caller. */
class TxAbort extends Error {
    constructor(readonly dbError: DbError) {
        super("transaction aborted");
    }
}

/** Rolls the transaction of a trial back after its `ok`. */
class TrialEnd extends Error {}

/** Maps a thrown DB error to a typed `constraint_violation` when SQLite reports a constraint code, else a generic `mutation_failed`. */
function mutationError(op: string, cause: unknown): DbError {
    const constraint = constraintOf(cause);
    return constraint ? { type: "constraint_violation", constraint, op, cause } : { type: "mutation_failed", op, cause };
}

/** Classifies a SQLite failure by its constraint code; `null` for any non-constraint error, and for a trigger refusal other than the project trigger. */
function constraintOf(cause: unknown): ConstraintKind | null {
    if (!(cause instanceof SQLiteError)) return null;
    switch (cause.code) {
        // A primary-key clash is a uniqueness violation from the caller's perspective.
        case "SQLITE_CONSTRAINT_UNIQUE":
        case "SQLITE_CONSTRAINT_PRIMARYKEY":
            return "unique";
        case "SQLITE_CONSTRAINT_FOREIGNKEY":
            return "foreign_key";
        case "SQLITE_CONSTRAINT_NOTNULL":
            return "not_null";
        case "SQLITE_CONSTRAINT_CHECK":
            return "check";
        case "SQLITE_CONSTRAINT_TRIGGER":
            return cause.message === PROJECT_REQUIRED_MESSAGE ? "project_required" : null;
        default:
            return null;
    }
}

/** A single forward-only schema step, applied in `version` order and recorded in `_migrations`. */
export type Migration = {
    version: number;
    up: string;
    /**
     * A code step that runs after `up`, in the same transaction, before the runner records the version. A throw
     * rolls back `up` too. It uses only its `db` argument: `db()`, `tryMutation`, and `withTransaction` reach the
     * shared connection, which exists only after the migrations.
     */
    run?: (db: Database) => void;
};

/**
 * Makes the parent folder of `path`. It does not spawn `mkdir`, which win32 lacks, and `dirname` of `node:path` splits a
 * path with the separator of its host. A failure is not an error here: the open of the database that follows reports it.
 */
export function ensureDir(path: string): void {
    try {
        mkdirSync(dirname(path), { recursive: true });
    } catch {
        // best effort
    }
}
