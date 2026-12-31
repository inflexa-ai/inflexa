# Design: the erase in each delete of an analysis

## Context

Migration 21 has the erase in its triggers: the append of a `redact` takes the content of its analysis in each log, and a foreign key refuses the delete of an analysis before that. Nothing calls it. Two paths delete an analysis: the route of the delete, and the prune of a dead anchor.

## Decisions

### One transaction: the `redact`, the erase, and the row of the analysis

After the erase, the log does not know the analysis any more. If its row stayed, a waiting fact could start a new chain for it. With one transaction, no such moment exists: an entry comes before the delete, or the append finds no row. The append of the `redact` does the three (migration 21, `appendProvLog`).

The signature is async, thus it comes before the transaction, and the size of the log decides the commit, as in each append. When the size moved, the delete signs again. An analysis with nothing in the log goes with a plain `DELETE`. When its first entry came between the look and that delete, the foreign key refuses it, and the delete looks again.

The append and the delete share one function for a try (the anchor, the signature, the commit, the flush, the anchor again) and give it a plan each. A second copy of these steps could give a success that a loss of power takes back.

### An analysis with nothing in the log needs no key

The delete of an analysis that has no entry in a log appends nothing and signs nothing. Thus a damaged key does not stop it.

### The callers ask the log before their first step

The steps before the delete of the row change the disk and Postgres, and they cannot go back. Thus the two callers ask first (`checkErase`). The question is the delete itself: it reads the key, compares the anchor, signs the `redact`, runs the transaction, and then takes the transaction back. Thus it finds each fault that the delete finds, and one function does the two. A removal with no signature would look like a loss, thus a damaged key refuses the delete. The message says how to repair the key or how to move it away.

- Alternative: a list of tests before the delete. The first version had one, and it said yes for a lost checkpoint and for an incomplete tree of another analysis.
- The cost is one more erase: 0.4 to 0.6 s for an analysis with 60,000 entries in a log of 120,000 (533 MB), and 0.06 to 0.08 s for 10,000 in 20,000 (89 MB). The WAL does not grow.
- For a person with no key, the question makes the key, as the first append does.

The prune asks for each of its analyses before its first purge, thus one bad answer changes nothing.

### A `VACUUM` removes the text

A delete in SQLite leaves the bytes in free pages. `secure_delete` does not find each copy: before SQLite 3.55, a row that moved in its page leaves its old text (text stayed after 37 of 360 erases). After a `VACUUM`: after 0 of 220.

### A write waits for the cleanup, and the cleanup waits for the work of its server

The `VACUUM` stops the thread of the server and holds the write lock of the database for its full time. The times, one run each on a Mac with SQLite 3.54.0 and other work on the machine:

| Database | Time |
| --- | --- |
| 91 MB | 0.4 s |
| 445 MB | 2.1 s |
| 887 MB | 8.8 s |
| 913 MB, and a reader that does not end | 15.2 s, and the cleanup fails |
| 1,823 MB, and a writer that waits 5 s | 14.0 s, and the write fails after 5 s |

A write of another process does not fail because the cleanup runs. It fails because it gives up. Thus the busy timeout of the shared connection is 60 s in place of 5 s. The table gives 4 to 10 ms for each MB, thus 60 s is about 6 GB of database. No measurement is above 1.8 GB. Measured:

| Case | A wait of 5 s | A wait of 60 s |
| --- | --- | --- |
| A write lock of 14 s | `database is locked` after 5.0 s | good after 13.9 s |
| A cleanup of 1,807 MB, 2 runs each | good, the cleanup took 7.2 and 8.4 s | good after 11.7 and 13.4 s |

The cost: a program that holds the write lock, for example a database browser with an open transaction, stops the server for up to 60 s at each write. In that time, the server also gives no answer to a stop. A write that took more than 10 s gives one WARN, which says who can hold the lock. The cleanup itself waits 5 s at most at each of its steps, because a reader that does not end would stop the server for 60 s. It cuts the WAL before the `VACUUM` and after it. The first cut finds a reader before something is written: SQLite cannot use the WAL again while that reader lives, thus each new try would add one more copy of the database to it (measured: 50 MB for each try with 50 MB).

The look before the cleanup covers only the work of this server: its start, its runs, and its chat turns. It is a courtesy, because a person who works then sees no stop of some seconds. Work that starts after the look stops for the time of the `VACUUM`, and then it goes on. When the look finds work, the cleanup looks again after 60 s, and the log of the CLI says one time what holds it back. A paused run ends only by an act of a person, and a courtesy must not keep the text. Thus a cleanup does not wait for a run or a chat turn any more when its oldest delete is one hour old, or in the future after the clock went back. The time of the delete is in the row, thus a new start of the server does not start this hour again. The row of the analyses of an earlier CLI has the time 0, thus the first cleanup waits only for the start of the server. A cleanup that failed tries again after one hour, and not after 60 s, because a try can stop the server for some seconds. One timer of 2 s takes the deletes that come one after the other, and the newest delete replaces the timer and a look that runs. The cleanup does not wait for the runtime, thus a server with no setup does its cleanup too. The log of the CLI has a line before it and a line with its time after it.

- Alternative: the cleanup also waits for the work of each other process. The first version did this with the locks of the data folder. A package acquisition has no lock there, and each new kind of work must know such a list.
- Alternative: `secure_delete = ON` with the `VACUUM`. Two ways to do one thing, and the erase writes 424 MB of WAL in place of 11.5 MB.

### A row says that a cleanup is due

`deleted_analyses` has a row for each deleted analysis whose text can still be on the disk. The transaction of the delete writes it. The cleanup reads the rows, runs the `VACUUM`, and then removes the rows that it read. A row has the time of its delete, and a later delete of the same id gives it a later time. Thus the cleanup leaves the row of a delete that it did not cover. After a full disk or a database that another process uses, the cleanup tries again after one hour. After a stop, the next start does it. The cleanup looks at the free space before the `VACUUM`, because SQLite finds a full disk only in the middle, with a WAL that took the last free bytes. It counts 2 times the pages in use and not the size of the file, because a person can delete an analysis when the disk is full, and most of the file is then free pages. It is the pattern of `deleted_projects`. The function of the harness that removes the rows of the recorder in Postgres joins this cleanup when the harness has it, and it needs the id.

The rows go after the `VACUUM`, thus the ids can stay in the free space of this table until the next cleanup. An id is random. The salt of the subject is gone, thus nobody can compute the key of a leaf from the id.

### The answers after a delete

`append` and `writeDocument` for an analysis with no row give `retry` (L20 of the log). `refused` is no way out: the recorder then sends a gap for the same analysis. Thus a fact that waits in Postgres at the delete stays there until the harness has the function that removes these rows. No fact waits before the log starts.

`read` for it gives `retry` too: an empty page would look like a full history. It looks at the row after the page, because an erase between the two gives an empty page.

### A delete whose flush failed has an answer of its own

The commit is good, and the row is gone. A loss of power can bring the analysis back until the next good flush of the log. The store gives `unflushed` with the reason, and not an error, because the callers must do the steps after a delete: the cleanup, the package farm, and the lock. The person gets an error that says the two facts. The same delete again finds no analysis, thus the text is the only place that says it. A prune stops there, and its message has the count of the deleted analyses.

## The responsibility map

| # | Rule | Place | Test |
| --- | --- | --- | --- |
| E1 | Each path that deletes an analysis erases its content in the same transaction, or changes nothing | `appendProvLog`, and the foreign key of migration 21 for `deleteAnalysis` | `prov_log_schema.test.ts`: "a fault after the erase" |
| E2 | No path deletes an analysis with entries without a signed `redact` | `erase` in `log_store.ts`, the triggers of migration 21 | `log_store.test.ts`: "The delete of an analysis with entries", "a first entry between the look and the delete" |
| E3 | A log that takes no erase refuses before the first step, only for an analysis with an entry, in the two modes and in the prune. The question finds what the delete finds, but for a disk that takes no page at the commit, and it changes nothing | `erase` with `isTrial`, and the two callers of `checkErase` | `analyses.test.ts` and `anchors.test.ts`: "A damaged key". `log_store.test.ts`: "the check finds each fault that stops the delete", "a damaged key", "a database with no WAL", "an anchor that the log does not contain" |
| E4 | No byte of the content is in `agent.db` and `agent.db-wal` after the cleanup. The random id can stay | `wipeDeletedText`, planned by each delete and each start (`planTextCleanup`) | `prov_log_schema.test.ts` (the bytes), `deleted_analyses.test.ts`, `serve.test.ts`: "a start with no runtime", `analyses.test.ts`: "each delete plans the cleanup" |
| E5 | A cleanup that is due is not lost, and it does not wait for the next delete: a stop, a full disk, a busy database, and a later delete of the same id leave its row, and a cleanup that failed has a new try after one hour | `deleted_analyses`, `clearDeletedAnalyses` | `deleted_analyses.test.ts`: "a full disk leaves the cleanup due", "comes back and goes again during a cleanup". `text_cleanup.test.ts`: "a cleanup that fails runs again". `projects.test.ts` |
| E6 | The other analyses still verify, and a late fact never starts a new chain | `appendProvLog`: the look at the row | `log_store.test.ts`: "An append at the same time", "A late entry" |
| E7 | An analysis with no row gives no empty history and takes no document | `read` and `writeDocument` in `log_store.ts` | `log_store.test.ts`: "A read after the delete" |
| E8 | A success of a delete that erases outlives a loss of power, and the anchor moves with it. A delete that is only committed says so | `tryAppend` in `log_store.ts`, for the append and the delete | `log_store.test.ts`: "a delete whose flush fails". `analyses.test.ts`: "committed and not on the disk". `backstop.test.ts`: "a delete that is not on the disk" |
| E9a | No write of another process fails because of a cleanup, when the cleanup ends in 60 s | `busy_timeout` in `primary.ts` | `util.test.ts`: "PRAGMAs applied". `write_contention.test.ts`: a write waits for the lock of another process, for 0.3 s. No test waits for more than 5 s: the measurement with a lock of 14 s is the evidence |
| E9b | No cleanup starts while its look finds the start of the server, or a run or a chat turn in the first hour after the oldest delete. The newest plan wins | `liveWork` and `plan` in `text_cleanup.ts` | `text_cleanup.test.ts` |

**Access.** The person of the machine only, through the delete and the prune. The busy gate and the locks of the project stay as they are.

**Copies.** The WAL and the free pages of `agent.db` (writer: SQLite, gone after the cleanup). The temporary file of the `VACUUM` (writer: SQLite, in the temporary folder, only the person can read it, gone at its close and at the end of the process). `agent.db.pre-14` (writer: migration 14, holds the old documents). This copy, a backup, the free blocks of the disk, and the dead rows of Postgres stay outside of this rule. The rows of `llm_usage` stay too: they hold the id, the agent, the names of the models, and counts of tokens, and they are no part of the log.

**At one time.**

| Pair | Result |
| --- | --- |
| A delete and an append to the same analysis | The queue in one process. The size, then the look at the row, for two |
| A delete and an append to another analysis | The size: the second one signs again |
| Two deletes of one analysis | The second one finds no row |
| A cleanup and a delete | The rows that the cleanup read before the `VACUUM` go. The row of the new delete stays for the next cleanup, also for the same id |
| A cleanup and work of the server | The cleanup waits for the end of the work that its look finds, for one hour after the delete at most. Work that starts after the look stops for the time of the `VACUUM` |
| A cleanup and a write of another process | The write waits up to 60 s, and it has a line in the log after more than 10 s. Then it fails with `database is locked` |
| A look at the work and a new delete | The new plan replaces the look, and the cleanup starts 2 s after the new delete |
| A cleanup and a reader that does not end | The cleanup stops after 5 s, with a WARN, and tries again after one hour. A reader that starts on an empty WAL can pass the first cut one time, thus the WAL gets one copy of the database at most. Test: `util.test.ts` |
| Two cleanups | One at a time in a process. For two processes, the second one waits 5 s and tries again after one hour |

**A stop after each step.** Before the commit: nothing changed in the log, and the delete can run again. After the commit and before the cleanup: the row of `deleted_analyses` brings the cleanup at the next start. After the commit and before the flush: a loss of power can bring the analysis back with its entries, and the anchor did not move, thus the log and the anchor agree. After the flush and before the anchor: the anchor is one append behind, as after each append. In the `VACUUM`: SQLite takes the old file or the new one, and the row stays.

## Risks

- [The server gives no answer during a `VACUUM`] → in the first hour after the delete, it does not start while the server has work, and the log of the CLI names it. A person who opens the TUI in that time waits for its end. An open chat that asks in that time can say that the server does not answer, and it goes on at the next answer.
- [A program of the person holds the write lock] → each write of the server waits up to 60 s, and the server gives no answer in that time, also not to a stop. A WARN names the programs that can hold the lock. At a start with a pending migration, the client gives up after 30 s, and the log has no reason before the end of the wait. Before, such a start failed after 5 s.
- [Two processes start an update during a cleanup of more than 20 s] → the first one waits for the write lock and holds the lock of the migration, and the second one gives up after 20 s, as before. The person starts it again.
- [A disk takes no page at the commit] → the question writes no page to the disk, thus only the delete finds it, after the steps on the disk and in Postgres. The row and the entries stay, and the person can delete again.
- [A damaged tree or a lost checkpoint refuses each delete of an analysis with entries] → a new log with a `successor` record is the way out, and it must exist before the log starts. For an anchor that the log does not contain, the message names the way: move the anchor file away.
- [A closed log holds entries, and the open log does not know the analysis] → `erase` looks at the open log only. No code makes a second log today. The change that adds the `successor` must give each analysis of a closed log a leaf in the open one, or look at each log here.
- [A cleanup, or a write that waits, stops the thread for more than about 40 s] → a background call of the harness renews its lease of 60 s each 20 s, thus its sweep can end a healthy call. This needs a database of more than about 4 GB, or a program that holds the write lock.
- [A late cleanup starts while the server waits for the last chat turns of a stop] → the stop takes longer by the time of the `VACUUM`.
- [Work that does not end holds the cleanup back, for example a paused run] → one hour after the delete, the cleanup runs beside it. The run stops for the time of the `VACUUM`, and then it goes on.
- [A data folder on a volume with no WAL] → no leaf can go into the log there, thus no entry comes into it. A folder that moved there with entries refuses the delete.
- [A free space of 2 times the pages in use is necessary] → a failure is a WARN with the bytes, and the row stays. The rule refuses a `VACUUM` that has the space in two cases: the temporary folder is on another disk, or the database is small. For 18.9 MB, a `VACUUM` was good with 30.7 MB free, and the rule asks for 38.6 MB.
