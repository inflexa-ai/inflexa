/**
 * Postgres data-access Result glue for cortex.
 *
 * The data-access layer (`state/`, `memory/`)
 * models failure as values: every function returns `ResultAsync<T, DbError>`.
 * The ONLY `try/catch` lives here, at the `pg` driver call — these three
 * wrappers turn a driver throw into an `err(DbError)`; everything above them
 * flows `ResultAsync`.
 *
 * House rules realized here (see `lib/result.ts`):
 *  - Absence is NOT an error. A missing row stays in the ok channel as a data
 *    variant (`ok(null)` / `ok([])`), never an `err`. `DbError` is reserved for
 *    a genuine driver/connection/constraint failure.
 *  - Control-flow exceptions (DBOS cancellation, `AbortError`) are NOT failures
 *    and are never captured as a `DbError`: the single-statement wrappers below
 *    only ever see driver throws, and `withTransaction` never catches a throw
 *    that escapes `fn` — a control-flow exception propagates untouched to the
 *    workflow-call seam (its `finally` only rolls back and releases).
 *
 * Consumers unwrap per their edge: HTTP routes `.match(...)`; DBOS step bodies
 * `unwrapOrThrow`; tool `execute` bodies `unwrapOrThrow` (the tool adapter of
 * the loop turns a throw into an error tool result).
 */

import { z } from "zod";

import { ResultAsync, err, ok, type Result } from "neverthrow";
import type { Pool, PoolClient, QueryConfig, QueryResultRow } from "pg";

import type { DomainError } from "./result.js";
import { errorNameOf } from "./thrown.js";

/** A query/mutation/connection accepted by the data-access layer. */
export type Querier = Pool | PoolClient;

/**
 * What a transaction body reads of the client `withTransaction` opens: one
 * structural `query`. A real `Pool` and `PoolClient` both satisfy it, and so
 * does a test double that answers `query` alone.
 */
export type TransactionQuerier = {
    // oxlint-disable-next-line typescript/no-unnecessary-type-parameters -- R is caller-bound: each call names its row shape (query<{...}>(...)); the default only types the unbound calls.
    query<R extends QueryResultRow = Record<string, unknown>>(
        queryTextOrConfig: string | QueryConfig,
        values?: unknown[],
    ): Promise<{ rows: R[]; rowCount: number | null }>;
};

/** What `withTransaction` reads of the pool it borrows from: one `connect`. */
export type Connectable = {
    connect(): Promise<TransactionQuerier & { release(destroy?: boolean): void }>;
};

/**
 * A storage-layer failure. Absence is deliberately NOT modelled: single-row
 * reads return `ok(T | null)` and mutations against a missing row return
 * `ok(0 rows)`, so "not found" rides the ok channel. `DbError` is reserved for
 * driver-level failures — a failed read, a failed write, a constraint trip, or
 * a lost connection. `op` is a stable, human-readable label (e.g.
 * `"runs.insertRun"`) used by `describeDbError` and in logs.
 */
export type DbError =
    | { readonly type: "query_failed"; readonly op: string; readonly cause: unknown }
    | { readonly type: "mutation_failed"; readonly op: string; readonly cause: unknown }
    | { readonly type: "connection_failed"; readonly op: string; readonly cause: unknown }
    | {
          readonly type: "constraint_violation";
          readonly op: string;
          readonly constraint: string;
          readonly cause: unknown;
      };

// DbError is a `DomainError` (string `type` + `cause`) — the compile-time
// check keeps it inside the cross-subsystem error vocabulary.
type _AssertDomainError = DbError extends DomainError ? true : never;
const _assertDomainError: _AssertDomainError = true;

/** A write that joins the transaction of another one, and whose `err` rolls the two back. */
export type AlsoWrite = (client: TransactionQuerier) => ResultAsync<void, DbError>;

/** pg SQLSTATE classes that mean "connection is gone", mapped to `connection_failed`. */
const CONNECTION_SQLSTATE = new Set([
    "08000", // connection_exception
    "08003", // connection_does_not_exist
    "08006", // connection_failure
    "08001", // sqlclient_unable_to_establish_sqlconnection
    "08004", // sqlserver_rejected_establishment_of_sqlconnection
    "57P01", // admin_shutdown
    "57P02", // crash_shutdown
    "57P03", // cannot_connect_now
]);

/** pg SQLSTATE → the violated constraint kind, for `constraint_violation`. */
const CONSTRAINT_SQLSTATE: Record<string, string> = {
    "23505": "unique",
    "23503": "foreign_key",
    "23502": "not_null",
    "23514": "check",
};

const SqlstateCauseSchema = z.object({ code: z.string() });

function sqlstate(cause: unknown): string | undefined {
    const parsed = SqlstateCauseSchema.safeParse(cause);
    return parsed.success ? parsed.data.code : undefined;
}

/** pg surfaces the tripped constraint's name on `.constraint`. */
const ConstraintCauseSchema = z.object({ constraint: z.string().min(1) });

function constraintName(cause: unknown): string {
    const parsed = ConstraintCauseSchema.safeParse(cause);
    return parsed.success ? parsed.data.constraint : "unknown";
}

/** A read throw → `connection_failed` for a connection SQLSTATE, else `query_failed`. */
function readError(op: string, cause: unknown): DbError {
    const code = sqlstate(cause);
    if (code && CONNECTION_SQLSTATE.has(code)) {
        return { type: "connection_failed", op, cause };
    }
    return { type: "query_failed", op, cause };
}

/**
 * A write throw → `constraint_violation` for a constraint SQLSTATE (carrying
 * the constraint name), `connection_failed` for a connection SQLSTATE, else
 * `mutation_failed`.
 */
function writeError(op: string, cause: unknown): DbError {
    const code = sqlstate(cause);
    if (code && code in CONSTRAINT_SQLSTATE) {
        return {
            type: "constraint_violation",
            op,
            constraint: constraintName(cause),
            cause,
        };
    }
    if (code && CONNECTION_SQLSTATE.has(code)) {
        return { type: "connection_failed", op, cause };
    }
    return { type: "mutation_failed", op, cause };
}

/** A one-line, user-facing description of a `DbError` for logs and error bodies. */
export function describeDbError(e: DbError): string {
    switch (e.type) {
        case "query_failed":
            return `database read failed (${e.op})`;
        case "mutation_failed":
            return `database write failed (${e.op})`;
        case "connection_failed":
            return `database connection failed (${e.op})`;
        case "constraint_violation":
            return `database constraint "${e.constraint}" violated (${e.op})`;
    }
}

/**
 * Wrap a read. A `pg` throw becomes `err(query_failed)` — or
 * `err(connection_failed)` for a connection SQLSTATE. Absence is the body's
 * concern: return `ok(null)` / `ok([])` from `fn` for a missing row.
 *
 * `fn` runs the driver call and returns the already-mapped value (`T`). Keep
 * `fn` to the single `await querier.query(...)` plus its row-mapping; do not
 * embed control-flow that could throw a non-driver error.
 */
export function tryQuery<T>(op: string, fn: () => Promise<T>): ResultAsync<T, DbError> {
    return new ResultAsync(
        (async () => {
            try {
                return ok(await fn());
            } catch (cause) {
                return err(readError(op, cause));
            }
        })(),
    );
}

/**
 * Wrap a write. A `pg` throw becomes `err(mutation_failed)`, mapped to
 * `err(constraint_violation{constraint})` for SQLSTATE 23505/23503/23502/23514
 * and `err(connection_failed)` for a connection SQLSTATE.
 */
export function tryMutation<T>(op: string, fn: () => Promise<T>): ResultAsync<T, DbError> {
    return new ResultAsync(
        (async () => {
            try {
                return ok(await fn());
            } catch (cause) {
                return err(writeError(op, cause));
            }
        })(),
    );
}

/**
 * Best-effort `ROLLBACK`: on a poisoned/closed connection it may itself throw,
 * and the original failure is what matters (an aborted transaction never
 * committed). `false` means that the state of the connection is unknown: it can
 * still run a statement or hold the open transaction, thus the caller must
 * destroy it.
 */
async function rollbackQuietly(client: TransactionQuerier): Promise<boolean> {
    try {
        await client.query("ROLLBACK");
        return true;
    } catch {
        return false;
    }
}

/** The code of an error of the server. An error of the network has a `code` too, but no `severity`. */
const ServerErrorSchema = z.object({ code: z.string(), severity: z.string() }).transform(({ code }) => code);
/**
 * Serialization, deadlock, a lock that did not come in time, a server that is a read-only copy for now, and a transaction that was
 * idle or open for too long.
 */
const RETRY_CODES: ReadonlySet<string> = new Set(["40001", "40P01", "55P03", "25006", "25P03", "25P04"]);
/**
 * Connection, login, a database that does not exist, resources, operator intervention, a fault of the system under the server. A
 * pooler can give the error of its own login or session, and then answer the next statement with another session.
 */
const RETRY_CLASSES: ReadonlySet<string> = new Set(["08", "28", "3D", "53", "57", "58"]);

/**
 * Whether the same act is known to pass later. `false` is no proof that it never passes: a pooler refuses a login with codes that
 * no list holds. An error with no answer of the server is a lost connection, except for a value that the driver cannot send and a
 * row that the code cannot read.
 */
export function canPassLater({ cause }: DbError): boolean {
    const code = ServerErrorSchema.safeParse(cause).data;
    if (code !== undefined) return RETRY_CODES.has(code) || RETRY_CLASSES.has(code.slice(0, 2));
    if (cause instanceof z.ZodError) return false;
    return !["TypeError", "RangeError"].includes(errorNameOf(cause) ?? "");
}

const COMMIT_OP = ":commit";

/**
 * True for a failed `COMMIT` of {@link withTransaction}. The server can complete such a commit later. Each other failure
 * of `withTransaction` leaves nothing.
 */
export function isUncertainCommit(error: DbError): boolean {
    return error.op.endsWith(COMMIT_OP);
}

/**
 * Run `fn`'s statements in one transaction against a dedicated `PoolClient`:
 * `BEGIN`, run `fn(client)`, `COMMIT` on `ok`, `ROLLBACK` on `err`. `fn`
 * receives the transaction's `client` — every statement inside MUST use it,
 * not the pool.
 *
 * CRITICAL FOOTGUN: the `pg` driver rolls back a transaction only when its
 * callback throws, but our mutations report failure by returning `err`. So
 * `withTransaction` rolls back itself whenever `fn` does not reach `COMMIT`.
 * Build the transaction body as a single `ResultAsync` chain whose first `err`
 * short-circuits to `fn`'s result — do NOT `.match`/swallow a mid-transaction
 * `err` inside `fn`, or that statement commits with the rest.
 *
 * `connect` / `BEGIN` / `COMMIT` driver errors become `err`. A throw that
 * escapes `fn` itself is NEVER caught here — a control-flow exception (DBOS
 * cancellation, `AbortError`) is DBOS's own signalling and must reach the
 * workflow-call seam untouched; the `finally` only rolls back the open
 * transaction and releases the connection so a cancelled tx never poisons the
 * pool.
 */
export function withTransaction<T, E = DbError>(
    pool: Connectable,
    op: string,
    fn: (client: TransactionQuerier) => ResultAsync<T, E>,
): ResultAsync<T, E | DbError> {
    return transact("BEGIN", pool, op, fn);
}

/**
 * {@link withTransaction} for writers that wait for each other. The settings go in the message of the `BEGIN`.
 *
 * At `READ COMMITTED`, a statement after a wait reads what the holder of the lock committed, also on a host with a stricter
 * default. A lock wait fails after 10 s. The server keeps the session of a lost host, and with it the locks, thus it ends the
 * session after 30 s with no statement.
 */
export function withLimitedTransaction<T, E = DbError>(
    pool: Connectable,
    op: string,
    fn: (client: TransactionQuerier) => ResultAsync<T, E>,
): ResultAsync<T, E | DbError> {
    const limits = "SET LOCAL lock_timeout = '10s'; SET LOCAL idle_in_transaction_session_timeout = '30s'";
    return transact(`BEGIN ISOLATION LEVEL READ COMMITTED; ${limits}`, pool, op, fn);
}

function transact<T, E>(begin: string, pool: Connectable, op: string, fn: (client: TransactionQuerier) => ResultAsync<T, E>): ResultAsync<T, E | DbError> {
    return new ResultAsync(
        (async (): Promise<Result<T, E | DbError>> => {
            let client: Awaited<ReturnType<Connectable["connect"]>>;
            try {
                client = await pool.connect();
            } catch (cause) {
                return err(writeError(op, cause));
            }
            let committed = false;
            try {
                const begun = await tryMutation(`${op}:begin`, () => client.query(begin));
                if (begun.isErr()) return err(begun.error);

                const inner = await fn(client);
                if (inner.isErr()) return err(inner.error);

                const done = await tryMutation(`${op}${COMMIT_OP}`, () => client.query("COMMIT"));
                if (done.isErr()) return err(done.error);

                committed = true;
                return ok(inner.value);
            } finally {
                const clean = committed || (await rollbackQuietly(client));
                client.release(!clean);
            }
        })(),
    );
}
