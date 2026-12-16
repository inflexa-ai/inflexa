import { Database, SQLiteError } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { type Result, ok, err } from "neverthrow";
import { PROJECT_REQUIRED_MESSAGE, type ConstraintKind, type DbError } from "./errors.ts";
import { db } from "./primary.ts";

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
        return db().andThen((conn) => ok(fn(conn)));
    } catch (cause) {
        return err(mutationError(op, cause));
    }
}

/**
 * How a transaction takes the write lock. A `deferred` transaction takes it at its first write. A transaction
 * that reads and then writes must be `immediate`: in WAL mode a deferred one fails with `SQLITE_BUSY_SNAPSHOT`
 * when another connection wrote after its read, and the busy timeout does not apply. The write lock of an
 * immediate transaction also makes its read a guard, because no other connection writes before its commit.
 */
export type TransactionMode = "deferred" | "immediate";

/**
 * Runs `fn`'s writes in one SQLite transaction: they commit together, or roll back together
 * if `fn` yields an `err`. Reach for this whenever a single logical change spans multiple
 * mutations (e.g. a message and its first part) so a mid-way failure can't leave a partial.
 */
export function withTransaction<T>(op: string, fn: () => Result<T, DbError>, mode: TransactionMode = "deferred"): Result<T, DbError> {
    return db().andThen((conn) => {
        try {
            // bun's transaction() rolls back only when its callback throws, but our mutations
            // report failure by returning `err`. Bridge the two: re-throw the DbError (boxed in
            // TxAbort) to force the rollback, then unwrap it back into the Result in the catch.
            let value!: T;

            const tx = conn.transaction(() => {
                fn().match(
                    (v) => {
                        value = v;
                    },
                    (e) => {
                        throw new TxAbort(e);
                    },
                );
            });
            if (mode === "immediate") tx.immediate();
            else tx();
            return ok(value);
        } catch (cause) {
            if (cause instanceof TxAbort) return err(cause.dbError);
            return err(mutationError(op, cause));
        }
    });
}

/** Boxes a mutation's `DbError` so it survives bun's throw-to-rollback and the original failure (not a generic wrap) reaches the caller. */
class TxAbort extends Error {
    constructor(readonly dbError: DbError) {
        super("transaction aborted");
    }
}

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
