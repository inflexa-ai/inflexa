# Design

## Context

- `listThreads` (`src/memory/thread-store.ts`) sends one count statement and one page statement on `cortex_analysis_threads`.
- `cortex_report_versions` has one row for each report thread (a unique key on `thread_id`). A record that replaces the version keeps its `version_id` and its `created_at`.
- `cortex_report_session_state` has one row for each report thread (the primary key is `thread_id`). Its `document` column holds the draft, or `NULL`.
- `cortex_artifacts` has one writer, `registerStepArtifacts`. It writes only the paths under `runs/{run}/{step}/`. Thus a file of a chat thread or of a report session has no row.
- Each file that a session writes outside a run already reaches one place: the optional notice `syncSessionFile` (`src/workspace/session-files.ts`). The callers are `run_script` scratch writes, `write_derived`, `write_file`, `edit_file`, and the GitHub clone. The write carries the session and its owner (`SessionFileOwner`): the thread for the scratch files of a session, and the analysis for a `write_file` or `edit_file` write.
- Cortex binds `syncSessionFile` to a Nexus registration. Its step sync reads the ledger only through `queryUnsyncedStepArtifacts` (a run and a step), and it writes only by `artifact_id`.

## Goals / Non-Goals

**Goals:**

- One `listThreads` call gives the page state of each report of the page.
- A file that a session wrote outside a run has a ledger row that names its owner, with the owner kinds of Nexus.
- The report pin, the step sync, and what a host sends to its own store do not change.

**Non-Goals:**

- No backfill of the files that sessions wrote before this change.
- No ledger row for the page `index.html` of a report session. It does not reach the notice, and the page is the report itself.
- No change of the GitHub clone owner or of the `SessionFileOwner` type.
- No new `role` value. The role keeps only the kind of file.

## Decisions

### The page state rides in the page statement

The page statement selects the page of threads in a subquery, then it joins the page to the two report tables with `LEFT JOIN`. The outer statement orders by `updated_at DESC, thread_id` again, because a join keeps no order of its subquery. The joins read the existence of the draft (`document IS NOT NULL`) and the `version_id` of the version and `COALESCE(recorded_at, created_at)`, never the JSONB documents. The count statement does not change. Thus the read stays at two statements, and the joins touch only the rows of the page, through the unique key of each table.

The store gives `ListedThread = Thread & { reportPage: ReportPageState | null }`:

- `null` when `thread_type` is not `report`
- `{ state: "none" }` when the thread has no draft and no version
- `{ state: "draft" }` when the thread has a draft and no version
- `{ state: "recorded", versionId, recordedAt }` when a version exists. A version wins over a draft, because a recorded report keeps a draft row.

`recordedAt` is the time of the newest record. A record that replaces the version keeps its `version_id` and its `created_at`, thus `created_at` is the time of the first record. A new nullable column `cortex_report_versions.recorded_at` holds the time of each record, and the list reads `COALESCE(recorded_at, created_at)`, thus a version that the migration found gives its first time.

Alternative: one more statement for each page, keyed by the thread ids. It costs a round trip and gives nothing that the join does not give.

### The owner of a row is a column, as in Nexus

`cortex_artifacts` gains `owner_kind` (`run`, `thread`, or `analysis`) and `owner_id`. These are the owner kinds of `study.artifacts.owner_kind` in Nexus. `owner_id` holds only the id that no other column holds: the thread of a thread owner. The run of a run owner is `source_run`, and Nexus keeps it in `run_id` the same way. The analysis owner has no id, as in Nexus. The role keeps only the kind of file. Thus a file that a session wrote is a `step_output` with no run, and its owner tells it from a run file. A list that asks for `role=step_output` then gives the run files and the session files, as the artifact list of Nexus does in the cloud.

Alternative: a role for each owner (`session_output`). It mixes the kind and the owner in one column, and the thread of an analysis-owned file needs one more column.

### The ledger row comes from a wrapper around the notice

`assembleCoreRuntime` wraps the bound notice one time: `withSessionLedger(pool, logger, deps.syncSessionFile)`. Each consumer of the notice receives the wrapper in place of `deps.syncSessionFile`, thus no tool changes. The wrapper writes no row for a path under `imports/`, where only the GitHub clone writes. A clone copy is an import that each thread of the analysis shares. A row for each copied file would cost one statement for each of up to 5,000 files. The wrapper upserts the row, then it calls the notice of the host when one is bound. A failed upsert goes to the log, and the notice of the host still runs, because the two are independent copies of one fact.

The row: `role = 'step_output'`, `source_run` and `source_step` `NULL`, the owner of the write (`write.owner`: `thread` with its thread id, or `analysis` with no id), the hash and the size of the write, and the `created_at` of the first write. The owner is the same value that the notice of the host gives to Nexus in cortex, thus the two records of one write agree.

Alternative: write the row inside `syncWrittenFile`. That function holds no pool, and each caller then needs a pool in its deps. Each call of `syncWrittenFile` gets its notice from `assembleCoreRuntime`, thus the wrapper reaches exactly the writes that reach `syncWrittenFile`, with one change.

### A run row wins over a session row

The session upsert updates a conflicting row only when its owner is a thread or the analysis. Thus a `write_file` into a step folder never clears the run of a run row. The run row keeps its hash and its size too, as it does today. A fresh hash on a run row would change what a later report pin holds for a run file, and that is not part of this change. The step upsert sets the owner `run` with its run id, thus a step registration of a path replaces a session row whole.

### The pin selects the run rows and the input rows

`queryAnalysisArtifacts` selects each row that is not a session row: a row with a run, and an `input` row. Its one caller is `pinReportSnapshot`. The members are the same as before this change: the run files and the input rows that older hosts wrote. Without the filter, each scratch script and each derived table of a different session becomes a member of each new pin, in each host. The membership of a report is not part of issue #1004.

### A session row goes with its thread or its file

- `purgeThread` gives each row whose owner is an erased thread to the owner `analysis`, with no owner id, in its transaction, and it keeps the row. The store removes no file, thus a row stays while its file can stay. No owner column keeps the purged thread id, but the path of a scratch file holds it, the same as the folder on disk. A host that removes a folder of a session deletes the session rows under it with `deleteSessionArtifactsUnder`. The cli does that for each `report-sessions/<thread>/` that a purge with `files: "remove"` removes. No host removes `conversation-sessions/<thread>/`, thus those files and their rows stay listed. The statement scopes by the `analysis_id` of the purged thread, and no index serves the owner, thus it reads the ledger of one analysis: 215 ms for a subtree of 3 threads and 439 ms for 1,001 threads, at 364,000 rows of one analysis. A partial index cuts that to 10 to 132 ms, but its build is a scan of the heap under the lock of the migration. A session write that commits after the purge, or a purge of an old replica, keeps the erased thread id as the owner, the same race as the messages of a turn.
- The record of a report version deletes the session row of each derived table that its prune removed or found absent. A failed `rm` keeps the row, because the file stays.

### The schema

One migration adds the owner and `cortex_report_versions.recorded_at`, in this order:

1. `owner_kind TEXT NOT NULL DEFAULT 'run'` on `cortex_artifacts`. The default is a change of the catalog, thus each existing run row reads `run` with no write.
2. `owner_id TEXT`, nullable.
3. The `CHECK` constraints, `NOT VALID`:
   - the three kinds
   - `(owner_kind = 'thread') = (owner_id IS NOT NULL)`
   - `cortex_artifacts_role_check`: `role <> 'input' OR (source_run IS NULL AND source_step IS NULL)`, an `input` row has no run and no step.

   `NOT VALID` reads no row under the lock, and Postgres checks each write after the migration. Each stored row satisfies each check: the update below gives the analysis to each row with no run, and each writer of an `input` row wrote no run and no step. Each write of an old replica satisfies each check: it writes no owner column, thus its insert gets the owner `run` with no owner id, and its upsert keeps the owner of the row.

   This migration does not add the check that a run owner has a run (`source_run IS NOT NULL OR owner_kind <> 'run'`). An old cortex replica writes an `input` row with no owner column, thus the row gets the default owner `run` and no run, and the check would refuse that insert during a rolling deploy. A later migration adds the check after each replica runs this code, and it must first give the analysis to each such row. This change validates no constraint. A `VALIDATE CONSTRAINT` takes `SHARE UPDATE EXCLUSIVE` and blocks no read or write (276 ms and 196 ms at 2,001,000 rows), but it must run in a transaction of its own. The migrator holds `ACCESS EXCLUSIVE` from the `ALTER` to the commit of the whole batch, thus a validation in the same batch reads each row under that lock.
4. `UPDATE ... SET owner_kind = 'analysis' WHERE source_run IS NULL AND owner_kind = 'run'`: only the `input` rows, through the index that holds `source_run`.
5. `recorded_at TIMESTAMPTZ`, nullable, on `cortex_report_versions`, last, under a `lock_timeout` of 2 s (`VERSIONS_LOCK_TIMEOUT_MS`).

Each statement is safe to run again. The migrator runs in one transaction, thus each lock stays to the commit. The artifacts come first, because a reader of the artifacts can be long (a pin or a page count takes 0.9 to 1.7 s at 500,000 rows of one analysis), and a wait for it then holds no lock of the versions. A reader of the versions reads one row. The purge of an analysis takes the two tables in the same order, thus the two cannot deadlock. A wait for the versions holds the lock of the artifacts, thus it stops after 2 s. Then the whole migrator transaction fails, nothing is applied, and the host runs it again at its next start, the same path as the 5 s bound of each migration.

The timeout of the versions must stay above `deadlock_timeout` (1 s by default). Postgres cancels an autovacuum that blocks a lock only at the deadlock check. At a timeout of 1 s, the lock timeout fires first, and an autovacuum of the versions fails the migration. A test compares the two values.

Measured at 2,001,000 artifact rows (20,010 inputs) and 100,000 versions, through `initCortexState`, 3 runs each:

- No long reader: the migration applied, and the lock of `cortex_artifacts` was held 560 to 817 ms.
- A 5 s reader of the versions: the migration failed with `55P03` and applied nothing. The lock of `cortex_artifacts` was held 2,616 to 2,672 ms.
- An autovacuum of the versions: the migration applied in 1,664 to 1,799 ms, and Postgres cancelled the autovacuum each time. A control `ALTER` at 1 s failed with `55P03` each time.

Alternatives:

- Copy `source_run` into `owner_id`. The update of 1,980,990 rows held the lock for 29.2 s, and the heap grew from 480 MB to 984 MB. No read needs the copy.
- A `CHECK` in the `ADD COLUMN`. It reads the whole heap under the lock: 724 MB at 2,001,000 rows.
- `recorded_at NOT NULL DEFAULT now()` with a copy of `created_at`. It held `cortex_report_versions` for 657 to 693 ms at 100,000 versions, more than the `cortex_artifacts` part, and the heap grew from 11 MB to 23 MB. Thus the column stays nullable, and the list reads `COALESCE(recorded_at, created_at)`.

A row with a run is a run row in each read, whatever its `owner_kind`. During a rolling upgrade, an old replica (0.56) writes run rows with no owner column, and the default gives its insert the owner `run`. Its upsert over a session row of the same path sets the run and keeps the session owner. One SQL expression gives the owner kind that each read sees: `run` for a row with a run, else `owner_kind`. The session predicate is that kind `thread` or `analysis` on a row that is not an `input` row. The pin selects each row that is not a session row, and the page reads the owner kind and the thread id from the same expression. Thus each read treats that row as a run row. Three effects of the window stay:

- A pin that an old replica makes holds each session row as a member, because its pin has no filter.
- A record that an old replica makes keeps the `recorded_at` of an earlier record of a new replica.
- An `input` row that an old replica inserts has the owner `run` and no run. The page reads it as `ownerKind` `run` with `runId` `null`. It is no session row, because its role is `input`, thus the pin keeps it and no session write or delete reaches it. The later migration gives it the analysis.

## Risks / Trade-offs

- [The ledger of cortex grows by one row for each session file] → The rows are small, and the step sync never selects them.
- [A client that reads `role=step_output` as run files only sees session files] → The entry carries `ownerKind`, and a session file has no run. Flamme Results then shows them with no run, as Lumen Results does in the cloud. The pull request names the change.
- [A file written before the change has no row] → It stays as it is today: absent from the list.
- [The folder delete of the cli names each erased thread, also a thread with no report folder] → The delete matches the first two segments of a path with a hashed equality, thus 1,000 folders cost about the same as one: 0.52 s against 37.9 s for a prefix match, at 500,000 rows of one analysis. The hash needs a plan for the actual list. `pg` sends the statement with no name, thus Postgres makes that plan. A generic plan (a named statement, or `plan_cache_mode = force_generic_plan`) compares each row with each folder: 421 to 432 ms against 63 to 113 ms at 1,001 folders and 125,000 rows with no run.
- [A session row can outlive its bytes when a host removes a file and not its row] → The cli deletes the rows of each folder that its purge removes. The same is true of a run row. The open of such a file reports the missing file.
