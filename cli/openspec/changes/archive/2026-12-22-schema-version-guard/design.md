# Design

## Context

- `db()` in `src/db/primary.ts` is the only opener of the database. The local server calls it in `runServe`, before the bind. The `store`, `sandbox`, and `setup` commands, and the detached transfer children, call it in their own process, with no server.
- Many reads of these commands turn a failed read into an empty answer, because a machine with a damaged database must stay usable.
- The server of an automatic start is a detached child. Its stderr is the server log, and `inflexa server start` gave only `the server exited with code 1`.
- A newer CLI can migrate while an older process has the database open: a newer `inflexa store ls` opens the database with no server, and an older server with active work stays after an upgrade.
- A probe with Bun on macOS shows two facts of SQLite. The last connection that closes writes a WAL that a crash left into the database file, also at the exit of the process. A read-only connection never does this, but it cannot open a WAL database that has no `-wal` file.

## Goals / Non-Goals

**Goals:** a refusal at the open, with the bytes of the database file and of its WAL unchanged, a refusal at each later use, and a clear message in the terminal and in the TUI.

**Non-Goals:** a path back to an older schema, and a new migration.

## Decisions

- **One function decides: `supportedVersion(db, migrations)`.** `db()` calls it before the PRAGMA `journal_mode = WAL`, which writes the header of a database in a different journal mode. The runner calls it at its start and after its last migration, for a newer process that migrates while this process waits for the lock, or while the lock fails open.
- **Each `db()` call tests an open connection.** `tryQuery`, `tryMutation`, and `withTransaction` all call `db()`, thus one line covers each read and each write. A prepared statement reads the version: 1.4 µs for each call.
- **The error is a `DbError` type of its own, `schema_too_new`.** The commands must stop on it, and they must not stop on a damaged database.
- **Each transaction is `immediate`.** The version read makes a deferred transaction read-first, and SQLite does not apply the busy timeout when such a transaction becomes a writer. Each caller of `withTransaction` writes, thus the mode has no other value.
- **One gate shows the refusal of a live server.** Many readers turn a failed read into an empty answer, thus a check in each route misses some. The middleware `newerDatabaseGate` calls `db()` before each data route. It is behind the credential check, because the message holds the path of the database. The table "Route groups" gives its place. A migration in the middle of one request can still give an empty answer or a generic error: the next request gives the reason.
- **A flush claims the pending adds after its waits.** The claim deletes the rows. A claim before the wait needs a second write to put them back, and the guard can refuse that write. The claim and the flights are one transaction, thus no migration lands between them. The wait for a slot comes after it. When the guard refuses the flush there, its flight stays `queued`, and the sweep of the next supported process puts the approvals back.
- **`exitOnNewerDatabase()` comes before the work of each command that opens the database in its own process.** In `setup` it comes after the validation of the answers, because the open migrates an older database. It is not in the registration of the `machine` commands, because `upgrade`, `server stop`, and `down` must work beside a newer database.
- **A delete of store content fails closed.** `sweepStoreFlights` gives the read error, and the reclaim and the debris pass then delete nothing. This also holds for an older server that meets the refusal at a later use.
- **A connection whose open fails closes while a read-only connection is open.** The read-only connection is then the last one, and it cannot write the WAL into the database file. A read-only connection for the version read itself is the alternative. It fails on a database with no `-wal` file, which is the normal state on Linux. If the read-only connection does not open, the close goes on with a warning in the log, and the person still gets the error of the open.
- **`busy_timeout` moves to the first PRAGMA**, because the version read comes before the other PRAGMAs and can meet a lock.
- **The parent of a detached start reads what the child wrote to the log.** It measures the log before the spawn, and it reads at most the last 4 KiB after that point, without the header line that the spawn writes. The alternative, a version test in the parent, makes a second place that opens the database.

## Responsibility map

| Rule | Enforced at | Test | Findings |
| --- | --- | --- | --- |
| R1. A version above the newest migration gives an error with the two versions, and no other error replaces it | `src/db/primary_migrations.ts` (`supportedVersion`, `refuseNewer` after a lock timeout), `src/db/primary.ts` (`closeUnchanged`) | `schema_version_guard.test.ts`, `migration_runner.test.ts` | S3, K6, K8, K9, X7 |
| R2. The refusal comes before each write of `db()` | `src/db/primary.ts` (`db`) | `schema_version_guard.test.ts`, WAL and DELETE | S6 |
| R3. Each failed open closes its connection and writes nothing, also after the exit | `src/db/primary.ts` (`closeUnchanged`), on each error path of `db()` | `schema_version_guard.test.ts` and `serve.test.ts`, a WAL that a crash left | X2, S1, S4, K4, K5, T3, T4, S10, S11, L5, L6 |
| R4. A version that rises during the wait for the lock is refused | the end of `migrateUnderLock` | `migration_runner.test.ts` | |
| R5. The person sees the reason at a start and at a command with no server | `startFailureReason`, `exitOnNewerDatabase` | `serve.test.ts` (the real commands, `setup` too), the start of the TUI | K2, X4, S7, M3, M4 |
| R6. A connection that is already open refuses each read and write | `src/db/primary.ts` (`stillSupported`) | `schema_version_guard.test.ts` | X1, S2, K3 |
| R7. A failed read of the live acquisitions is no proof that none is live | `sweepStoreFlights` and its two callers that delete | `store.test.ts` | K1 |
| R8. The version read of a transaction runs under its write lock, and each transaction waits for a lock | `src/db/util.ts` (`withTransaction`, always `immediate`). `claimPendingStoreAdds` uses it too | `write_contention.test.ts` | X5, T1, S8, L1, U2, N1, M1 |
| R9. The person sees the reason when the refusal comes at a later use, and a response to a request with no credential does not hold it | `src/server/app.ts` (`newerDatabaseGate`, before each data route), `describeDbError` of `store_flight.ts` | `app.test.ts`, `store_flight.test.ts` | X6, T2, S9, S12, L3, R11, U1, U3, N2, M5 |
| R10. `setup` changes nothing before its answers are valid | `src/modules/infra/setup.ts` (`setup`) | `setup.test.ts` | L2 |
| R11. An approved package add is not lost before its acquisition starts | `flushPendingStoreAdds`, `deleteDeadStoreFlight` | `store_flight.test.ts` | M2, F1, V1, Q1, P2, F2, Y1, R1, W1 |
| R12. A live reclamation starts no flush child, and an add starts one after its end | `startPendingFlushChild` | `store_flight.test.ts` | Q2, P1 |

Route groups:

| Group | Place | Reason |
| --- | --- | --- |
| `browser_session`, `license` | before the gate | They read no database, and each later request needs the sign-in. |
| `updates`, `server` | before the gate | They are the remedy: the update, the stop, and the restart. |
| `setup`, `setup/connection` | before the gate | They read no data of an analysis, and a boot that waits for setup needs them. |
| `fs`, `projects`, `sources`, `store`, `customization`, `anchors`, `analyses` and each group under it, `attention`, `paused-work` | behind the gate | They read the database. `customization` reads the analysis of a relative path. |
| `machine` | behind the gate | `open-directory` and `sandbox` read the database. The other routes of the group are of no use to a client that can open nothing. |
| `/gui` | outside `/api`, no gate | It needs no bearer token, and it reads no database. |

Concurrency:

| Pair | Result |
| --- | --- |
| A newer CLI migrates, an older process opens | The older process is refused at the first read, or after its wait for the lock. |
| A newer CLI migrates, an older process has the database open | The next `db()` call of the older process is refused. A single write whose `db()` call came before the commit of the migration can still land. A transaction cannot, because it reads the version under its write lock. |
| Two processes of one version write | Each waits for the lock up to 5 s. |
| A reclamation runs, the gate or a turn end starts a flush | No child starts. The next window of the gate after the reclamation starts one. |

Questions for the user: none.

## Risks / Trade-offs

- [SQLite makes the `-shm` file, and an empty `-wal` file, when it reads a WAL database] → They hold no schema and no row. SQLite makes them again at each open.
- [An older server whose connection is refused at a later use can move the WAL into the database file at its exit] → It opened that database correctly, and the frames are the commits of the newer CLI.
- [An older server that is refused at a later use cannot save the records of a run or of a package acquisition that is live] → They are lost at its exit. A run leaves a line in the log. A write into the newer schema is the damage that the guard prevents.
- [An add that a person stops during the wait for a slot comes back, because its flight is `queued` with a dead holder] → The sweep cannot tell a stop from a crash or a refusal, and an approval must not get lost.
- [A database in a different journal mode with the journal of a crash changes at the first read, because SQLite rolls the journal back] → The CLI always sets the WAL mode.
- [The output of a child that crashes can hold a stack trace] → It is the reason of that crash, and the bound is 4 KiB. The refusal prints one line.
