# Design

## Context

The recorder of the harness keeps each fact in Postgres until the store of the host says that the log has it (`harness/src/provenance/recorder.ts`, `ProvLogStore`). Thus the CLI needs no queue of its own. The kernel owns the formats, and `@inflexa-ai/tlog` owns the tree, the proofs, and the signed notes.

`agent.db` has one shared connection in WAL mode with `synchronous = NORMAL`. In that mode, a loss of power can take back the last commits.

## Goals / Non-Goals

**Goals:** a store that the recorder can use, with tables that a later import, a second log, and an erasure do not have to rebuild.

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

The kernel owns the kinds, the forms of a subject, and the limit of an entry. A copy of these rules in a trigger refuses the next kind of the kernel for all time, until a migration. The triggers hold the rules of an append-only tree only.

### An insert trigger covers each unique key

`INSERT OR REPLACE` deletes a row with no delete trigger, because `recursive_triggers` is off. The rule "the index is the next one" stops a replacement of the same index only. A probe replaced an old leaf through its second unique key, with a correct next index. Thus the trigger compares each unique key.

### A subject has its key in a column

The subject key of a leaf is the hash of a salt and the text of the subject. SQL cannot make it. Thus `prov_log_subjects.subject_key` leads from a subject to its leaves with one index. The trigger of the entries compares the key of the leaf with the key of the subject, thus the column and the leaves cannot disagree.

### The checkpoint closes an append

The insert of a checkpoint tests that the append before it is complete: the size is the count of the leaves, each new leaf has its entry, and the count of the tree hashes is the one of a tree of this size. With one hash too few or too many, the rule of the next index would refuse each later append for all time.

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

Thus no append is a success in a data folder on such a volume, or on a network folder with no WAL. A database with no WAL gets no leaf. On a volume that refuses the flush, the commit comes before the refusal, thus the first request of an analysis is in the database with a signed checkpoint and no success. The store says each of the two with one ERROR, with the folder and the reason. The recorder tries again and again, thus the next ERROR comes only after a flush that was good.

The call of `F_FULLFSYNC` needs the C library. Its path is the constant `/usr/lib/libSystem.B.dylib`. For a name with no folder, `dlopen` looks in the working folder first, and the CLI runs in the project folder of a person.

A flush that fails is a `retry`, although the commit is in the database. The same request again brings no new leaf, and it flushes before its success. Thus each success has a flush after the commit of its entries, and each commit of a leaf went to the WAL that the flush writes.

The cost is about 4 ms for each append on a Mac with an M-series chip. The full append of the store takes 4.8 ms for one entry of 2 KB and 11.5 ms for 64 entries (p50), at 100,000 leaves and on a small log. Without the flush, it takes 1.1 ms and 9.1 ms. On a machine with a busy disk, the flush alone takes 6 ms (p50), 20 ms (p95), and 42 ms (p99), and an append of 64 entries takes 53 to 183 ms (p99). The flush stops the event loop for that time. The change that connects the recorder must measure it with a chat that is open.

- Alternative: `synchronous = FULL` for the full connection. Each write of the CLI is slower, and macOS still has no flush. In images of a power loss that we made from a trace, Postgres on another drive had the mark of the recorder without its entry in 529 of 1000. With the flush, it was 0 of 1000. A power loss would also take back leaves whose checkpoint another machine has seen, and the next append would sign a second tree of that size.
- Alternative: a second connection. It needs the schema guard a second time.

## The responsibility map

| # | Rule | Place | Test |
| --- | --- | --- | --- |
| L1 | `leaf_index` and `hash_index` are the next ones of their log | the insert triggers of the migration | `prov_log_schema.test.ts` |
| L2 | No update, no delete, and no replacement through any unique key | the triggers of the migration | `prov_log_schema.test.ts` |
| L3 | Leaves, hashes, entries, and the signed checkpoint commit together, and no checkpoint closes an incomplete append | `appendProvLog`, the insert trigger of the checkpoints | `log_store.test.ts`, `prov_log_schema.test.ts` |
| L4 | Only the size that was signed commits | `appendProvLog`, `append` | `log_store.test.ts`, two processes |
| L5 | One leaf for each analysis, kind, `eventId`, and part | `append`, the unique key | `log_store.test.ts`, the same calls to the in-memory log of the kernel |
| L6 | A success outlives a loss of power, also one with no new leaf: each commit of a leaf goes to the WAL, the WAL is on the disk, and each later checkpoint keeps the order | `appendProvLog` refuses a database with no WAL. `flush` in the store is the one place of `append` that gives a success. `flushCommits` and `syncFileResult` have no second way. `checkpoint_fullfsync` for the later checkpoints | `util.test.ts`, `fs.test.ts` "a refused full flush" and "refuses the barrier", `log_store.test.ts` "The disk refuses the flush" and "A database with no WAL", `prov_log_schema.test.ts` for `appendProvLog` |
| L7 | `refused` is only for a defect of one entry, and `replay-differs` has a committed entry or an earlier entry of the request as its proof | `failureOf`, `entryOf`, `storedIdentityOf` | `log_store.test.ts` |
| L8 | A failed read is an error, never an empty log | `read`, `originOf` | `log_store.test.ts` |
| L9 | The delete of an analysis changes no row of the log | no foreign key to `analyses` | `log_store.test.ts` |
| L10 | A page has 4 MiB of entries, or one leaf, and a page that stops early leaves no read open | `listProvLogLeaves` | `log_store.test.ts` |
| L11 | A document has the digest of its name and an analysis that exists | `writeDocument`, the foreign key | `log_store.test.ts` |
| L12 | The store adds no fact about a person | the columns | `log_store.test.ts` |
| L13 | Each value of the table above has its proof before an answer, and a difference is a `retry` | `planAppend`, `leavesOf`, `storedIdentityOf` | `log_store.test.ts` "A damaged log" and "A stored entry that a damage hides" |
| L14 | Two copies of one database never each grow without a sign | the anchor, in the next change | the next change |
| L15 | The CLI loads native code for the flush only from an absolute system path, and no setting changes it | `DARWIN_C_LIBRARY` | `fs.test.ts`, with a planted library in the working folder |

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
| An append and the delete of the analysis | No relation |
| An append and a read | A page is one snapshot of the database |
| A document and the delete of the analysis | The foreign key: no document stays |

## Risks / Trade-offs

- [The old CLI cannot open the database after the migration] → the schema guard stops it with a message. The latest release has no guard, thus a release with the guard must come before the release with this migration.
- [The entries of a deleted analysis stay in `agent.db`, with command lines and names of files] → a decision of a later change. An erasure replaces the delete triggers of the entries and of the subjects, with no rebuild.
- [A person can change the file with another tool] → the triggers do not run. A verification finds a changed row by the signatures and the tree. It finds a removed subject or a removed entry only when it counts the leaves of the tree, thus the verification must do that. An append before it can sign a second chain for that analysis.
- [On Linux, a drive gives a real write error] → the first `fsync` fails, and the append is a `retry`. The kernel can then drop the pages, and a second `fsync` can be a false success. Only a new write of the WAL would solve it. Permitted: the drive is defective, and the database itself has the same limit.
- [No CI job of the CLI runs on macOS] → the tests of the full flush, of the barrier, and of the planted library run only on a Mac of a developer. The test of the absolute path runs on each platform.
- [Each append makes a checkpoint row of 0.3 KB] → permitted. Each checkpoint is a receipt.

## What a later change needs

No table changes for these. Each one is a duty of the change that does it.

- **An import of the old documents.** The entries of an old document are rows with an `eventId` of their own. One `operator` row with the type `replay` comes after them. Its subject is `log:<origin>`, and it has no `eventId`. A stop in the middle shows in the `eventId`s that are there. Its signatures are async, thus it runs after the migration and not in it. The `replay` names the first and the last leaf of the import, thus no other append can come between the two.
- **An erasure.** It replaces the delete triggers of the entries and of the subjects. Without more, the next subject gets the id of an erased one (`max(id) + 1`), and the entries of an erased analysis look like a new analysis. Thus it needs a table of the erased subjects, a next id above each `subject_id` of the entries, and a read that says "erased" and not "no leaf".
- **A second log.** The newest log is the open one, but no trigger refuses a leaf of an older log. The change that makes a second log adds that rule to the trigger.
- **A new key.** One log can have checkpoints of two keys after a person loses the key file. No single key then opens all of them. The change that connects the recorder needs a rule for it: a `key` entry in the log, or a second log.
- **A new column or a rebuild of `prov_logs`.** `ADD COLUMN` works. A rebuild copies the rows to another table, drops `prov_logs`, makes it again with its name, and copies the rows back, with `PRAGMA defer_foreign_keys = ON`. The order "make a new one and rename it" fails at the commit, because the foreign keys of the other tables count the dropped rows.
