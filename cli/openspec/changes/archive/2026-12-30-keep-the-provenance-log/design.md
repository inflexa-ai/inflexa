# Design

## Context

The recorder of the harness keeps each fact in Postgres until the store of the host says that the log has it (`harness/src/provenance/recorder.ts`, `ProvLogStore`). Thus the CLI needs no queue of its own. The kernel owns the formats, and `@inflexa-ai/tlog` owns the tree, the proofs, and the signed notes.

`agent.db` has one shared connection in WAL mode with `synchronous = NORMAL`. In that mode, a loss of power can take back the last commits.

## Goals / Non-Goals

**Goals:** a store that the recorder can use, with tables that a second log and the delete of an analysis do not have to rebuild.

**Non-Goals:** see "Impact" of the proposal.

## Decisions

### The signature comes before the transaction, and the size decides the commit

WebCrypto is async, and a transaction of `bun:sqlite` is not. An `await` inside a transaction of the shared connection would put the writes of other work into it. Thus an append reads the size, makes the leaves and the root, signs the checkpoint, and then commits only if the size is still the same. Else it starts again.

- Alternative: commit the leaves first and sign after it. A stop between the two leaves a tree size with no checkpoint, and each start then needs a repair.
- Alternative: the sync signature of `node:crypto` inside the transaction. The note of tlog is async, thus we would write the note format a second time.

The commitments are made one time, before the first try, because they hash each byte of the entries. A second process can move the size during a try. The worst case that we measured is an append of 64 entries of 45 KB beside two processes that append one small entry again and again. It needed at most 11 tries, and none of 25 appends gave up. The limit is 100 tries, then `retry`.

The appends of one process go through a queue of width 1. The size alone keeps the log correct, but appends that start together would then sign again for each one that commits first. 50 appends together, with 64 entries each, take 0.6 s with the queue and 1.3 s without it.

### A log id in each table

An origin names one tree. A database that a person restored from an older copy, and a data folder that two machines use, each need a second log in the same database later. A log id costs one byte in a row. Without it, the permanent tables need a rebuild.

### The origin is random

An origin from the installation id gives a second tree with the same origin after a person deletes `agent.db`. A verifier calls that a fork.

### The columns are the fields of the leaf record

The kernel makes the exact text again from the fields (`formatLeafRecord`). The text and the fields together would be two places for one fact.

### An append compares before it signs

A leaf that changed in the file does not change the stored tree hashes, and a tree hash that changed gives another root. Without a comparison, the next append signs that root, and a damage of the file becomes a part of the log. Thus an append proves what it signs and what it answers:

| Stored value | Its proof | A difference |
| --- | --- | --- |
| The origin, the size, and the tree hashes that make the root | The text of the newest checkpoint | `retry` |
| The newest leaf of the analysis | Its tree hash | `retry` |
| The salt and the key of the subject | The subject key in the newest leaf of the analysis | `retry` |
| The text and the nonce of a stored entry | The commitment of its leaf | `retry` |
| The event, the part, and the count of the parts of a stored entry | The signed predicate in its text | `retry` |

`replay-differs` is an answer for all time. Its proof is an entry that the commitment of a leaf holds, or an earlier entry of the same request. For a part that the log does not have, the append reads one other part of its event, because the predicate of each part has the count.

The comparison has two limits. An append does not prove a leaf that is not the newest: a full proof is an inclusion proof for each stored entry. It also does not see a row that is absent, or that a damaged column hides. The result of such a damage is a `retry`, a second leaf for an entry, or a second chain for an analysis. Only a person who replaces the entry, the nonce, and the commitment of a leaf together gets a wrong `replay-differs`. Each other case loses no entry. A verification of the full log finds all of them: it makes the tree again from the leaves, counts them, and compares each column with the signed text.

- Alternative: a verification of the full log before each append. It reads each leaf. The export and the verification do that.
- The append does not test the signature of the newest checkpoint. A person who loses the key file gets a new key, and the test would stop the log for all time.

### The size is the newest checkpoint

Each append writes its checkpoint, thus the tree size of the newest one is the size of the log. A second count from the leaves would be a second place for one fact. If the two do not agree, the insert triggers refuse the next leaf.

### The triggers hold no rule of the format

The kernel owns the kinds, the forms of a subject, and the limit of an entry. A copy of these rules in a trigger refuses the next kind of the kernel for all time, until a migration. The triggers hold the rules of an append-only tree only. These rules name the format, each with a reason. A `redact` is the last leaf of a chain, because the kernel knows the last leaf only from our own read. A `redact` is not the first leaf of a chain, because the deferred foreign key does not refuse it, and a permanent log cannot take it back. A kernel that permits such a leaf later needs a new trigger, and no rebuild. `analysis_id` comes from the prefix `analysis:` of a subject. If the kernel gives an analysis another form of subject, that subject gets no `analysis_id` and no foreign key, with no error. Thus such a change of the kernel needs a rebuild of `prov_log_subjects`.

### An insert trigger covers each unique key

`INSERT OR REPLACE` deletes a row with no delete trigger, because `recursive_triggers` is off. The rule "the index is the next one" stops a replacement of the same index only. A probe replaced an old leaf through its second unique key, with a correct next index. Thus the trigger compares each unique key.

### A subject has its key in a column

The subject key of a leaf is the hash of a salt and the text of the subject. SQL cannot make it. Thus `prov_log_subjects.subject_key` leads from a subject to its leaves with one index. The trigger of the entries compares the key of the leaf with the key of the subject, thus the column and the leaves cannot disagree.

### An erase is the append of a `redact`

The delete of an analysis must remove the complete content of its entries: the commands, the names, the persons, and also the salts and the nonces, because with them a person can test a guess. The leaves stay, else the tree and each other analysis do not verify.

The kernel has the record for it: a `redact` is the last leaf of the chain of its subject. Thus the store erases in the transaction that appends the `redact`, and the triggers compare with that leaf. A stop in the middle leaves the analysis complete, and no reader sees half of an erase.

- The same append deletes the row of the analysis, and the cascade takes its snapshot document, which is the fold of the full content. Else an entry between the erase and the delete starts a new chain with a new content. The id comes from the subject that the append erases, thus an erase never deletes another analysis.
- The row of the subject stays, with no text and no salt. `max(id) + 1` would give its id to the next subject.
- `analysis_id` is a column that SQLite makes from the text of the subject, with a foreign key to `analyses`. Thus the text and the reference cannot disagree. SQLite refuses the delete of an analysis before its erase, on each path that deletes one. It tests a reference only when the subject is new, thus the append looks at the row itself before each entry. In the transaction of a caller, the statement of the delete is good and the commit refuses, thus the full transaction goes.
- An erased subject takes no entry, else the content of an old leaf could come back.
- A `redact` needs an earlier leaf of its analysis in the open log. A `redact` as the first leaf of a chain is an error for each verifier, and the foreign key does not refuse it before the commit, where the row of the subject is empty again. The rule is in the insert trigger of the leaves, because a trigger sees each writer. After a release, another place needs a migration.
- Only an analysis can go away. The records of the log and of a key have no person and no file of an analysis, and nobody asked for their erase. A later migration can replace the trigger.
- An erase of 10,000 entries of 2 KB beside 50,000 others takes 0.25 s when the entries of the two analyses alternate in groups of 60, and 1.1 s when they alternate one by one (a median of 7 runs, on a Mac with other work). The process gives no other answer in that time, and a write of another process waits for 5 seconds (`busy_timeout`) and then fails.
- The erased text goes to no temporary file. SQLite copies the old pages of a statement to one when a later row can end the statement with an `ABORT`: 85 MB for the entries above. Thus the delete trigger of the entries has `RAISE(ROLLBACK)`, and SQLite tests `analysis_id` at the commit (`DEFERRABLE INITIALLY DEFERRED`), because the cascade of the delete of the row made the file too. A refusal still takes back the full transaction with its own error. An append in an outer transaction makes the file again, and its refusal ends that transaction. Thus `appendProvLog` refuses to run in one, and `writeProvLogDocument` too, because its statement copies the old document there. An UPDATE of many rows makes the file too, thus the erase empties the subject of each log with a statement of its own. That is a limit and no mechanism: such an UPDATE changed at most 17 pages in 100,000 erases with 100,000 subjects, and SQLite makes the file after 15 pages (31 on macOS). Thus with 100,000 analyses, about 3 of 100,000 erases can make it on Linux. `RAISE(ROLLBACK)` in its trigger did not prevent the file. The file would have an id and a salt. `temp_store = MEMORY` is no way out, because a `VACUUM` then holds the full database in memory.
- This change removes the rows. The free pages of `agent.db` still have their bytes. The change that connects the delete of an analysis also cleans them.

Alternative: triggers on `analyses` in the place of the foreign key. They give no typed error, and a rebuild of `analyses` drops them.

### One `redact` covers each log of the database

A closed log takes no leaf, because its last size is in the `successor` record of the next log. Thus no `redact` can come into it. The `redact` of the analysis in the open log covers the older logs too: the triggers find it through the text of the subject. Thus the text of the open log goes last: without it, nothing finds the `redact` for an older log, and the text there could never go away. The change that makes a second log must give each analysis of the older one a first leaf in the new one, for example a `gap` that says that its earlier events are in the log before.

After the erase, nothing connects the empty subject of the older log with that `redact`. A verifier of the older log sees an entry that is absent, and not that a `redact` removed it. No older log exists before the change that makes a second one, and that change must add the connection.

- Alternative: a new type of the `operator` record. SQL cannot compare it with the rows, and the kernel needs a release for it.

### The checkpoint closes an append

The insert of a checkpoint tests that the append before it is complete: the size is the count of the leaves, each new leaf has its entry, the analysis of a new `redact` is empty, and the count of the tree hashes is the one of a tree of this size. With one hash too few or too many, the rule of the next index would refuse each later append for all time.

### The entries are in a table of their own

A row of 2 KB fits one time in a page of 4 KiB. The leaves and the hashes stay dense, and the read of the head does not touch the entries.

### The newest document has its own table

`analyses.provenance` belongs to the recorder of today, with its three integrity columns. The foreign key of the new table does two things: the delete of an analysis deletes its document, and no document comes back after it.

### A flush after the commit, and not a stronger commit

`synchronous = FULL` with `fullfsync = ON` does not empty the cache of the drive on macOS: the SQLite of Apple makes `F_BARRIERFSYNC` from it, which holds the order and no more. Thus an append commits as each other write does, and then writes the WAL file to the disk with `F_FULLFSYNC` (`fsync` on Linux, `FlushFileBuffers` on Windows). The commit is one append to the WAL, and a power loss after the flush finds it there.

A success has one way to happen: the strongest flush of the platform was good, and the entries stay on the disk when SQLite moves them. Each other case is a `retry`, and the entries wait in Postgres:

- A volume that refuses `F_FULLFSYNC`. An `fsync` does not take its place, because an error of the drive looks the same.
- A database with no WAL. A commit there is the delete of a journal, and no flush of a file proves it, also not a flush after the WAL is back. Thus the transaction of an append reads the journal mode and writes no leaf there. An old `-wal` file in the folder changes nothing.
- A volume on macOS that takes `F_FULLFSYNC` and refuses `F_BARRIERFSYNC`, by the manual FAT and UDF. An entry is in the WAL until a checkpoint moves it into `agent.db`, at the exit of the last process or before the WAL starts again. SQLite then writes `agent.db`, makes a barrier, and cuts the WAL. If the volume refuses the barrier, the SQLite of Apple uses an `fsync` and says nothing.

We made images of a power loss from traces of the store. In the traces with an exit, a checkpoint, or a stop of the process after a success, 0 of 11,000 images lost a success on a volume with the barrier, and 202 of 1000 on one without it, in the trace with an exit. On Linux, where `fsync` waits for the disk, it was 0 of 5500. The barrier is an answer of the volume: a drive that takes it and does not obey it is not visible to the CLI.

Thus no append is a success in a data folder on such a volume, or on a network folder with no WAL. A database with no WAL gets no leaf. On a volume that refuses the flush, the commit comes before the refusal, thus the first request of an analysis is in the database with a signed checkpoint and no success. The store gives one ERROR for the first failure, with the folder and the reason. The recorder tries again and again, thus the next ERROR comes only after a flush that was good. A second reason before that shows only in the `retry`.

The call of `F_FULLFSYNC` needs the C library. Its path is the constant `/usr/lib/libSystem.B.dylib`. For a name with no folder, `dlopen` looks in the working folder first, and the CLI runs in the project folder of a person.

A flush that fails is a `retry`, although the commit is in the database. The same request again brings no new leaf, and it flushes before its success. Thus each success has a flush after the commit of its entries, and each commit of a leaf went to a WAL. The flush writes that WAL, or a checkpoint moved the leaf into `agent.db`, with a sync, before it cut the WAL.

The cost is about 4 ms for each append on a Mac with an M-series chip. The full append of the store takes 4.8 ms for one entry of 2 KB and 11.5 ms for 64 entries (p50), at 100,000 leaves and on a small log. Without the flush, it takes 1.1 ms and 9.1 ms. On a machine with a busy disk, the flush alone takes 6 ms (p50), 20 ms (p95), and 42 ms (p99), and an append of 64 entries takes 53 to 183 ms (p99). The flush stops the event loop for that time. The change that connects the recorder must measure it with a chat that is open.

- Alternative: `synchronous = FULL` for the full connection. Each write of the CLI is slower, and macOS still has no flush. In images of a power loss that we made from a trace, Postgres on another drive had the mark of the recorder without its entry in 529 of 1000. With the flush, it was 0 of 1000. A power loss would also take back leaves whose checkpoint another machine has seen, and the next append would sign a second tree of that size.
- Alternative: a second connection. It needs the schema guard a second time.

## The responsibility map

| # | Rule | Place | Test |
| --- | --- | --- | --- |
| L1 | `leaf_index` and `hash_index` are the next ones of their log | the insert triggers of the migration | `prov_log_schema.test.ts` |
| L2 | No update, no delete, and no replacement through any unique key, except for an erase | the triggers of the migration | `prov_log_schema.test.ts` |
| L3 | Leaves, hashes, entries, and the signed checkpoint commit together, and no checkpoint closes an incomplete append | `appendProvLog`, the insert trigger of the checkpoints | `log_store.test.ts`, `prov_log_schema.test.ts` |
| L4 | Only the size that was signed commits | `appendProvLog`, `append` | `log_store.test.ts`, two processes |
| L5 | One leaf for each analysis, kind, `eventId`, and part | `append`, the unique key | `log_store.test.ts`, the same calls to the in-memory log of the kernel |
| L6 | An answer that the recorder keeps for all time outlives a loss of power, also a success with no new leaf and a `replay-differs`: each commit of a leaf goes to the WAL, the WAL is on the disk, and each later checkpoint keeps the order | `appendProvLog` refuses a database with no WAL. `flush` in the store is the one way of `append` to such an answer. `flushCommits` and `syncFileResult` have no second way. `checkpoint_fullfsync` for the later checkpoints | `util.test.ts`, `fs.test.ts` "a refused full flush" and "refuses the barrier", `log_store.test.ts` "The disk refuses the flush", "A refusal whose stored entry is not on the disk", and "A database with no WAL", `prov_log_schema.test.ts` for `appendProvLog` |
| L7 | `refused` is only for a defect of one entry, and `replay-differs` has a committed entry or an earlier entry of the request as its proof | `failureOf`, `entryOf`, `storedIdentityOf` | `log_store.test.ts` |
| L8 | A failed read is an error, never an empty log | `read`, `originOf` | `log_store.test.ts` |
| L9 | An analysis gets an entry only when it has a row in `analyses`, and the row stays until the erase | `appendProvLog` looks at the row in its transaction. The foreign key of `analysis_id` refuses the commit of a delete before the erase | `prov_log_schema.test.ts` "an analysis with a subject in the log keeps its row", `log_store.test.ts` "A delete before the erase" |
| L10 | A page has 4 MiB of entries, or one leaf, and a page that stops early leaves no read open | `listProvLogLeaves` | `log_store.test.ts` |
| L11 | A document has the digest of its name and an analysis that has a row | `writeDocument`, `writeProvLogDocument` | `log_store.test.ts` |
| L12 | The store adds no fact about a person | the columns | `log_store.test.ts` |
| L13 | Each value of the table above has its proof before an answer, and a difference is a `retry` | `planAppend`, `leavesOf`, `storedIdentityOf` | `log_store.test.ts` "A damaged log" and "A stored entry that a damage hides" |
| L14 | Two copies of one database never each grow without a sign | the anchor, in the next change | the next change |
| L15 | The CLI loads native code for the flush only from an absolute system path, and no setting changes it | `DARWIN_C_LIBRARY` | `fs.test.ts`, with a planted library in the working folder |
| L16 | A content goes away only when it is of an analysis whose newest leaf in the open log is a `redact`, the open log goes last, and the entry of the `redact` never goes away | the delete trigger of the entries, the update trigger of the subjects | `prov_log_schema.test.ts` "the erase of a subject" and "in a closed log" |
| L17 | A signed `redact` is true: its analysis is empty in each log, and its row and its document are gone, also when the row was gone before | `appendProvLog`, the insert trigger of the checkpoints, and L9 for the older logs | `prov_log_schema.test.ts` "no checkpoint closes a redact before the end of its erase" and "the append of a redact erases its analysis in each log" |
| L18 | No content of an erased analysis comes back | the insert trigger of the entries, L9 | `prov_log_schema.test.ts` "no entry comes back to a leaf of an erased subject" |
| L19 | A closed log takes no leaf, no tree hash, no checkpoint, and no subject | the insert triggers of these tables | `prov_log_schema.test.ts` "goes into a closed log" |
| L20 | An entry that the log does not have, of an analysis with no row, is a `retry` with its own reason. It gives no ERROR, and it does not hide the ERROR of a disk. Each other refusal of the database gives the ERROR | `appendProvLog` gives `no-analysis`, and `noAnalysis` in the store is the one place of the text | `log_store.test.ts` "A late entry", "a refused reference", and "A deleted analysis" |
| L21 | No text that an erase or a new document replaces goes to a temporary file of SQLite, and no append ends the transaction of a caller | `appendProvLog` and `writeProvLogDocument` refuse to run in a transaction, the erase empties one subject for each statement, `RAISE(ROLLBACK)` in the delete trigger of the entries, the deferred foreign key of `analysis_id`. No read statement of the connection stays open during a write. The limit: with about 100,000 analyses on Linux, the file can have one id and its salt | `prov_log_schema.test.ts` "an erase copies no old text to a temporary file", "an erase with 12 closed logs", and the two writes in another transaction |
| L22 | A `redact` is never the first leaf of its analysis, for each writer | the insert trigger of the leaves | `prov_log_schema.test.ts` "a redact of an erased analysis", "a redact of an id that never had an entry", and "a redact of a subject that has a row and no leaf" (for each writer) |

**Access.** The person of the machine only. No route and no command reads or writes the log.

**Copies.** The document of an analysis: key `analysis_id`, writer `writeDocument`, replaced by the next one, deleted with the analysis. It can be behind the log for all time, and a reader compares its digest with the snapshot entry. No other copy.

**A stop of the process.**

| Moment | What is left | What comes next |
| --- | --- | --- |
| Before the commit, also with a signed note | Nothing. No reader saw the note | The recorder sends the entries again |
| After the commit, before or in the flush | The entries. A loss of power can take them back | The recorder sends them again. L5 finds them or writes them again, and L6 flushes |
| After the flush, before the answer | The entries | The recorder sends them again, and L5 gives a success |
| After a document, before its snapshot entry | A document that no entry names | A reader finds no equal digest and folds the log |
| In the migration | The old schema | The migration runs again |

A full disk is an error of the commit, thus a `retry` with nothing written. An error of the flush is a `retry` with the entries in the database.

**Two at one time.**

| Pair | Result |
| --- | --- |
| Two appends, one process | The queue: one after the other |
| Two appends, two processes | L4: the second one makes its leaves again, also when the head that it read is past the size that it read |
| Two first requests for the origin | An immediate transaction: one log |
| An append and the delete of the analysis | L9: the database refuses the delete before the erase. L20: an entry after the delete is a `retry` |
| An append and an erase of the same analysis | L4: the second one makes its leaves again |
| An append and a read | A page is one snapshot of the database |
| A document and the delete of the analysis | The foreign key: no document stays |

## Risks / Trade-offs

- [The old CLI cannot open the database after the migration] → the schema guard stops it with a message. The latest release has no guard, thus a release with the guard must come before the release with this migration.
- [Nothing appends a `redact` yet, and L9 refuses the delete of an analysis with entries] → nothing appends an entry yet either. The delete of an analysis must erase before the CLI starts its log.
- [A log that takes no append also stops the delete of an analysis with entries, because the erase is an append. This is a damaged tree, a key file that does not read, or a database with no WAL] → a second log is the way out of a damaged tree, and the change that makes it comes with the delete or before it. For the key file and for no WAL, the delete refuses with a message that names the remedy, before its first step.
- [A person can change the file with another tool] → the triggers do not run. A verification finds a changed row by the signatures and the tree. It finds a removed subject or a removed entry only when it counts the leaves of the tree, thus the verification must do that. An append before it can sign a second chain for that analysis.
- [On Linux, a drive gives a real write error] → the first `fsync` fails, and the append is a `retry`. The kernel can then drop the pages, and a second `fsync` can be a false success. Only a new write of the WAL would solve it. Permitted: the drive is defective, and the database itself has the same limit.
- [No CI job of the CLI runs on macOS] → the tests of the full flush, of the barrier, and of the planted library run only on a Mac of a developer. The test of the absolute path runs on each platform.
- [Each append makes a checkpoint row of 0.3 KB] → permitted. Each checkpoint is a receipt.

## What a later change needs

No table changes for these. Each one is a duty of the change that does it.

- **The delete of an analysis, and the prune of the analyses of a folder that is gone.** Each analysis with a leaf in the log needs its own signed `redact`. One with no leaf has nothing to erase, and the delete of its row is enough. A refusal of the log must come before the first step that cannot go back. Thus the order is: first the test of the key, the WAL, and the tree, then the purge of Postgres, and then the append of the `redact`, which deletes the row with the last copy of the id. A `redact` can be in the database and its flush can fail. The row is gone then, and no second `redact` can come. Thus the delete must say that the analysis is deleted, and that a loss of power can bring it back until the next good flush of the log. The change also cleans the free pages and the WAL. A read of an analysis with no row must say `retry` and not "no leaf".
- **The facts that wait in Postgres.** A fact that waits at the delete keeps its content there, and the log gives it a `retry` for all time (L20). `refused` is no way out: the recorder then sends a gap for the same analysis, and only `replay-differs` ends that gap, which would say that the log has the fact with another content. Thus the delete must remove these rows from Postgres.
- **A second log.** The newest log is the open one. The change that makes a second log gives each analysis of the older one a first leaf in it. Before it, an analysis with entries and no row in `analyses` needs its `redact` in the older log, or its row back, because the new log takes no entry of it. It also connects an erased subject of the older log with its `redact`, for example with a nullable column. `ADD COLUMN` works.
- **A new key.** One log can have checkpoints of two keys after a person loses the key file. No single key then opens all of them. The change that connects the recorder needs a rule for it: a `key` entry in the log, or a second log.
- **A rebuild of `analyses`.** Only one order works: copy the rows to another table, drop `analyses`, make it again with its name, and copy the rows back, with `PRAGMA defer_foreign_keys = ON`. The `DROP TABLE` deletes the rows of each child table through the cascade, also the documents of the log, thus copy these rows too. The test of such a migration needs a log with an entry, because only an entry makes the foreign key refuse.
- **A new column or a rebuild of `prov_logs`.** `ADD COLUMN` works. A rebuild copies the rows to another table, drops `prov_logs`, makes it again with its name, and copies the rows back, with `PRAGMA defer_foreign_keys = ON`. The order "make a new one and rename it" fails at the commit, because the foreign keys of the other tables count the dropped rows.
