# Design

## Context

- A row of `cortex_prov_events` holds a content (`delta`), a gap (`gap`), or the two. No code deletes a row, because the rows are the only memory of the numbers and of the event ids that the permanent log has.
- `turnProvEventIntoGap` is the only place that gives a gap to a row with a content. `keepAlone` of the recorder stores a gap with no content already.
- After a purge nothing says that an analysis is deleted. The row of `cortex_analysis_state` goes, but an analysis with only a chat never had one, thus its absence says nothing.
- A fact can come after the purge, for example from a chat that a host did not stop, and a fact that waited at the purge can get its refusal later.
- The purge accepts an id that is no UUID. `cortex_prov_events.analysis_id` is a UUID, thus such an id has no fact.

## Goals / Non-Goals

**Goals:**

- After a purge, no row of the analysis that is a gap has a content, whatever the order of the purge and of the refusal is.
- The names, the numbers, and the reasons stay. The numbers continue after a purge.

**Non-Goals:**

- A fact that waits for the log at the purge. The log is permanent and gets the fact, as the act promised.
- A command that restores an analysis. A purge has no undo.

## Decisions

### The purge writes the id of the analysis into a table of its own

`cortex_purged_analyses` has one column, the id. It is the one stored fact that says "this analysis is deleted", and `turnProvEventIntoGap` is its one reader.

- A mark on the rows of the purge is not sufficient, because a fact can come after the purge.
- The absence of the rows of the analysis is not sufficient, as the context says.
- To keep no content of any gap is less code. But then a defect of a host or of the kernel destroys the only copy of a fact while the analysis lives, and the user decided for the deletion only.

### The purge and the refusal take one lock

With no lock, a refusal can read the table before the commit of the purge and write its row after it, and the content stays. A second look at the row does not help, because PostgreSQL reads the other table with the old snapshot. Thus the two take the advisory lock that the numbering has already (`ANALYSIS_LOCK_SPACE` and the hash of the id), each as a statement of its own before it reads.

- The refusal comes first: the purge waits for its commit, and then it empties the row.
- The purge comes first: the refusal waits for its commit, and then it finds the id and keeps no content.
- The level is `READ COMMITTED` in the two, thus each statement after the lock has a new snapshot.
- A refusal is rare, thus the extra lock costs nothing for a fact that the log takes.
- Each wait for the lock fails after 10 s. A refusal that fails is a wait: the next pass does it again. A purge that fails rolls back, and the caller runs it again.

### The purge locks the rows in the order of the mark

`markProvEventsAppended` changes a page of rows, and a gap can be one of them. It locks them in the order of `event_id` already. The purge changes each gap of the analysis, thus it takes the same order. With another order, each can hold a row that the other one needs. PostgreSQL then stops one of the two, and a stopped purge fails the deletion of a person. The advisory lock is no answer here, because the mark runs for each page of facts.

The mark sets the level `READ COMMITTED`, as the numbering and the refusal do. With a stricter default of the host, a mark that waited for a purge fails, because the purge changed its rows.

### A host that is lost during the purge

The purge is a transaction of many messages. When the network of the host is lost before the commit, the server keeps the session, and with it the lock and the rows of the gaps. The numbering of the analysis then fails, and the mark of a gap and the insert of its `eventId` wait. Because a pass of the recorder waits for each analysis, the facts of each other analysis wait too.

Thus the step lets the server end the session after 30 s with no message. The 30 s start when the last statement of the host ends. The longest one is the update of the gaps: about 1 s for 100,000 gaps with contents of 1 kB, and 5.2 s for 1.1 GB of contents. The purge rolls back, and the caller runs it again. Each wait of the mark for a row fails after 10 s, as each wait of the numbering, of the refusal, and of the purge does. No fact is lost in these cases: the next pass does the work again.

A plain read of the recorder has no such limit, the first query of the numbering included. It waits only for a change of the schema or a `VACUUM FULL`, and the limit of the driver ends that wait, as for each read of the harness.

The server can also end the session of a host that is slow and not lost. Thus the pool of the purge needs a listener for the end of a session (`listenToSessions`), else the process of the host stops. `createPool` and `bootHarness` add it.

### No statistics of the content

`ANALYZE` keeps a sample of the values of a column, and a sent fact has no content. Thus the sample holds the content of the gaps, and it stays after the purge until the next `ANALYZE`. The column `delta` gets no statistics. No query compares it with a value, thus no plan needs them. The setting removes no sample that exists already. No host has one, because no host recorded a fact before the migration.

### The step is the last one of the transaction of the purge

An act that waits for a row of the purge can hold a row that a later delete needs. Thus the lock comes after each delete, and the transaction holds it only for the insert of the id, for one update, and for the commit.

### An id that is no UUID

`purgeProvEvents` does nothing for such an id. Such an analysis has no fact, and a comparison of its id with the column would fail the purge.

## The responsibility map

These rows are new, or they replace the rows with the same number in the design of `prov-event-store`. The other rows stay.

| # | Rule | Place | Test |
| --- | --- | --- | --- |
| I7 | No code deletes a row. A purge changes only the content of a gap | `purge-analysis.ts`, `prov-events.ts` | `purge-analysis.test.ts`: the rows, the numbers, and a waiting fact stay, and a fact that comes again adds no row |
| L8 | A refused entry is a gap. Its content stays while its analysis is not purged | `turnProvEventIntoGap` | A refusal before a purge keeps the content |
| G1 | After a purge, no gap of the analysis has a content | the last step of the purge | A gap that the log has, and a gap that waits |
| G2 | A fact that becomes a gap after the purge keeps no content, also one that came after the purge | `turnProvEventIntoGap` | A fact that waited at the purge, and a fact that came after it |
| G3 | G1 and G2 hold in each order of a purge and a refusal that run at the same time | the advisory lock in the two | The two orders, each with one transaction that is held open |
| G4 | The purge of an id that is no UUID passes | `purgeProvEvents` | The tests with such an id |
| G5 | A purge of one analysis changes no content of another one | the condition of the update | A second analysis with a gap |
| G6 | A purge and the mark of sent facts that run at the same time both pass, whatever the default level of the host is | The order of the row locks in the two, and the level of `markProvEventsAppended` | A purge and a mark of the same gaps in the two orders, on a host with the default `repeatable read` |
| G7 | A host that is lost during the last step of the purge holds its locks until 30 s after the end of its last statement at most | `purgeProvEvents` | The limits of the transaction after the step |
| G8 | Each wait of the numbering, the refusal, the mark, and the last step of the purge for the lock of the analysis or for a row fails after 10 s, and the row stays as it was | The one message of `prov-events.ts`, and `purgeProvEvents` | A numbering, a refusal, and a mark whose lock does not come, and the limits of the transaction of the purge |
| G9 | No `ANALYZE` after the migration copies the content of a fact into the statistics of the server | The migration | An `ANALYZE` of a table with gaps |
| G10 | The host answers for a purged analysis, else a waiting fact keeps its content for all time | The contract of `ProvLogStore` | None: it is a duty of the host |
| G11 | A system database that cuts the connection of the check fails the boot, and the process goes on | `assertPoolOnDbosDatabase` | A server that closes the connection |

**Access:** no caller gets a new right. The purge is the act of the host that deletes the analysis.

**Copies:** the id in `cortex_purged_analyses` is written by the purge only, and no code deletes it. It is an opaque id and holds nothing of a person.

**Concurrency:**

| Pair | Result |
| --- | --- |
| A purge and a refusal | The lock puts them in an order, and the content goes in each one |
| A purge and the numbering | The same lock. The numbering changes no content |
| A purge and the insert of a fact | An insert of a new `eventId` does not wait, and a later refusal of the fact finds the id. An insert of the `eventId` of a gap waits for the end of the purge, and then the first row stays. At a stricter level than `READ COMMITTED` that insert fails: `record` tries it again, and an act with a transaction of its own fails |
| A purge and the mark of a sent fact | The two can change the same rows, and each locks them in the order of `event_id`. Thus the second one waits, reads the new content, and there is no deadlock |
| Two purges of one analysis | The second one finds the id and changes nothing |

**Questions for the user:** none. The user approved the rule on 2026-12-28.

## Risks / Trade-offs

- [A purge passes, and the analysis lives on. The host fails to delete its own row, or a prune of the CLI stops because the folder came back] → the mark stays, and a refusal in the analysis keeps no content. The gap and the error record stay.
- [A process of 0.69.0 or earlier runs beside a process that records facts] → its purge writes no id, and its refusal keeps the content after a purge. A host must not start to record facts while such a process runs. Today no host records a fact.
- [The old bytes of an emptied row stay on the disk at least until `VACUUM`] → each delete of the purge has the same property, and no query reads them.
- [A fact that waits at the purge goes to the permanent log] → the contract of the purge says it, and the user knows it.
- [The migration has a name that is older than one on main] → Kysely stops the start of the host. The name is looked at again directly before the merge.
