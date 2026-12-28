# Design

## Context

`entryOf` (`src/provenance/event-map.ts`) gives a fact its `eventId`, its `scope`, and its delta, or a `gap`. The log refuses a second content for one `eventId`. A reader finds a loss by a hole in the `order` of a `scope`. The pool of the harness is on the database of DBOS (`assertPoolOnDbosDatabase`), thus an act and its fact can commit together.

## Goals / Non-Goals

**Goals:**

- From the return of `record`, or from the commit of an act, the fact cannot get lost.
- One stored row decides the state of a fact, and one place reads it.
- An act pays for one `INSERT` behind a savepoint. Another act waits for it only when the two keep the same `eventId`.

**Non-Goals:**

- The places that report facts, and the option that gives them the recorder. The next changes add them.
- The snapshot of the document.
- A change of the recorder of today (`src/provenance/seam.ts`).

## Decisions

### One table, and its row is the state

`cortex_prov_events`. The state of a fact comes from three columns, and no other place holds a state.

| Column | Value |
| --- | --- |
| `analysis_id`, `event_id` | The primary key. One fact, one row. `analysis_id` is a `uuid` |
| `seq` | An identity: the order of arrival |
| `scope` | The group of the number |
| `ord` | The number in the scope, null until the recorder gives it. Unique in the scope |
| `delta` | The JSON text of the content, null for a gap that never had one. Null after the log has the entry with this content. A row that became a gap later keeps it |
| `gap` | Null, or the reason word of the gap. A check of the table is the rule of the log for a reason, because the first reason stays |
| `appended_at` | Null until the log has each part |

- A check of the table permits only these states: a waiting row has a content or a reason, and a sent row has its number and, if it is no gap, no content.
- `delta` is `text`. `jsonb` changes a number and refuses U+0000.
- The delta is made when the fact is kept, and not when it is sent. Thus an upgrade of the kernel between two tries changes no byte.
- **A row that became a gap keeps its delta, also after the log has the gap.** It is the only copy of that content. The page of the recorder does not read it, because the log gets no content of a gap.
- **No code deletes a row.** The rows are the only memory of the numbers and of the `eventId`s. `purge-analysis.ts` names the table in the list of what it does not reach.

### The number comes when the recorder sends

The act stores its row with no number. The recorder gives the numbers of an analysis in one short transaction: an advisory lock on the analysis, then one statement that continues each scope from its highest number.

- A counter that the act locks holds that lock until the commit of the act. Two acts that lock the row of a run and the counter in two orders are a deadlock. A comparison before the build, with 3,343 facts (the largest known run), 32 writers, and a pool of 12: the insert alone had a p99 of 8.5 ms, and the counter 170 ms. With an act that works 5 ms before its commit, the counter had 1,478 ms.
- The final statements with the same facts, `fsync` on, on a machine with a load average of 15 to 18 for 12 CPUs: an insert has a p50 of 4.5 ms and a p99 of 11.3 ms, with the wait for a connection of the pool in it. The numbering takes 30 ms.
- A number comes from committed rows only, thus a rollback makes no hole.
- A fact that committed before another act started is there for each reader that sees the second one. Thus it has the lower number.
- The lock is a statement of its own, and the transaction is `READ COMMITTED`. In one statement, or at a stricter level, the snapshot is older than the lock, and the highest number can be old.
- The numbering has no limit of rows. It takes 3 s for 100,000 rows, and it holds the lock of one analysis. No act waits for that lock. An insert of an `eventId` that the numbering has in its hands waits for the end of the numbering, because `ord` is in a unique key.
- **The numbering is one message, and the message is the transaction.** With `BEGIN` and `COMMIT` in messages of their own, a host that is lost between them leaves the rows locked, and each insert of one of these `eventId`s waits with no limit. The server ends a transaction of one message alone. `idle_in_transaction_session_timeout` is no other way: it also ends the connection of a host that is slow, and it needs a setting of the server or one more message.
- Each wait of the numbering for a lock ends after 10 s, because the numbering of another process can hold one. Then the analysis waits for the next pass. An act holds no such lock: its insert of a known `eventId` locks no row.
- `analysis_id` has no statistics. They never know a new analysis, thus the planner expects one row for it, and the numbering reads n² rows. With 3,343 facts beside 10 other analyses, the numbering went from 936 ms to 47 ms.

### `record` and `recordIn`

- `record(facts)` is for a body or a step. It is one `INSERT` for a page of rows, and the caller waits. While the database is away, or for an error that a later try can pass, it tries again with a delay. Nothing else of the harness works without the database either. A stop of the harness ends the wait: when the last try fails too, the caller gets an `err`. Then not all of the facts are kept, thus the unit of work is not done. A restart reports the facts again, and the ones that are kept already stay.
- `recordIn(client, facts)` is for the transaction of an act. It has no delay. A `SAVEPOINT` holds each insert, thus a refused row does not abort the act.
- **An error that a later try can pass is no refusal, also in an act.** After a lock that did not come in time, a deadlock, or a serialization failure, `recordIn` gives an `err` and leaves the transaction aborted. Thus the act cannot commit without its fact, and the retry of the act keeps the two. A gap in its place would say for ever that a correct fact has no content.
- **The severity FATAL says something about the session, and never about the row.** The server ended the session or refused it: a new password, a role with no login, no right to connect, a database that does not exist, too many connections. Thus each such error is a wait, with each code. A list of codes is not sufficient: `REVOKE CONNECT` gives 42501, which is also the code of a statement with no permission. Each code that a list misses loses a fact.
- These errors of a statement can pass too: the classes 08, 53, 57, and 58 (a fault of the system under the server), and the codes 40001, 40P01, 55P03 (a lock that did not come in time), and 25006 (a server that is read-only during a failover). XX000 is not one of them: it can come for one value each time, and a wait would then hold the run for ever.
- The driver gives the severity in the language of the server. Thus the classes 28 and 3D are in the list too, for a server with other messages than English.
- An error of the driver with no SQLSTATE means that the connection failed, thus it is a reason to wait. A `TypeError` or a `RangeError` is not: the same value fails each time.
- The two have one rule for a refused row: a list goes row by row, a row alone goes one time as a gap, and then one error with the `eventId`. This never throws into the work of a person.
- When the table has some of the facts already, one debug record gives their count. A restart does that each time. It is also the only sign of a second content for one `eventId`: the first content stays.
- An insert has no limit of its own. The pool of the harness ends each query after 5 minutes, and an insert waits only for an open transaction with the same `eventId`.

### One loop sends

A loop in the process ticks each second. It sends the analyses that got a fact in this process. Each 60 seconds, and at the start, it sends each analysis that has a waiting row. Four analyses go at one time.

- For one analysis: give the numbers, ask the host for the origin, then read the waiting rows by `seq` in pages, sign, append, and mark. The request to the host is in no transaction.
- **An analysis that failed waits for the next pass of 60 seconds.** Thus a log that is away gets one try each minute for each analysis, and one analysis with a wrong key does not slow the others. A table of delays does the same with more state.
- A tick can come between the insert of an act and its commit. Then the fact waits for the next pass, 60 seconds at most.
- A pass goes through each analysis that has a waiting row, four at one time. Thus a log that hangs for many analyses makes the others wait for the limit of 30 seconds of each group. It loses nothing.
- **The place in the log says nothing.** Two facts that did not see one another can get to the log in another order than their numbers. The fold sorts by the number, thus the document is the same (`prov-kernel/vectors/README.md`, "The fold").
- **No lease.** Two processes can send the same entry. The log takes the same entry two times as one, and the cost is one request. A lease can expire, and it is a second state.
- A request has at most 64 entries and 4 MiB, which are the limits of the log. A page has at most 64 rows and 4 MiB of content, or one row.
- Each request to the host has a limit of 30 seconds, because a request that never ends must not stop the loop.
- The signer gets 8 requests at one time, for all analyses together, because a signer can be a service. A request whose time limit is over does not count: a signer that hangs must not hold the place for ever.
- After the first signature of a page that fails, the page asks for no other one. Thus a signer that hangs costs one limit of 30 seconds for each analysis of a group, 2 minutes for four. No other analysis can go out in that time, because all of them need the signer.
- The origin comes from the host at each pass. A stored origin needs a rule for the day on which the host changes it.

### What refuses an entry

- The kernel divides a content into parts, and it refuses one that no reader of the log accepts (`divideDelta`). Then the row becomes a gap with `refused` or `too-large`.
- The log refuses one entry of a request. The adapter of the host gives `refused` only for a defect of that entry, with one of the reasons. Then the row becomes a gap, and the rest of the request goes again. When the refused entry is one part of a content, the parts after it are not sent. The parts before it can be in the log already. They are true, and the gap says that the fact is not complete.
- **Each other failure is a wait, also one of the signature.** `divideDelta` refuses each content that a statement refuses. Thus a refused statement has a wrong origin, which is a defect of the host. A gap for it would destroy each fact of the analysis.
- A gap that conflicts is in the log already (`prov-kernel/vectors/README.md`, "The identity of a record"), thus its row is complete. A gap that the log refuses for another reason stays in the store, with an error at each send of its analysis. It does not hold the rows after it.

### The place in the boot

`bootHarness` takes `provenanceLog`. It makes the recorder from its own pool and logger, starts it after `launchDbos`, and stops it in `closePool`: after the drain of the background calls, which report facts, and before `pool.end()`. A body that waits for the database does not hold the shutdown before that: `DBOS.shutdown()` waits for no body, and the drain of the background calls has a limit. The stop of the recorder ends the wait.

The stop sends the rest for 5 seconds at most. At that limit the recorder ends: it starts no append, no signature, no analysis, and no pass after it, and it waits for no answer, because the pool closes next. What already runs can end: a signature that waits for the public key, and a statement, because the end of the pool waits for it.

The assembly of the runtime takes the recorder in the next change, with the first caller.

The host and the harness share texts, plain objects, and functions only: the envelope, the signer, the digest, and the actors. No object of a class of the kernel or of `tsprov` crosses. Thus a second copy of the kernel in a build of a host breaks nothing.

## The responsibility map

| # | Rule | Place | Test (`recorder.test.ts`, unless named) |
| --- | --- | --- | --- |
| I5 | The numbers of a scope start at 0 with no hole. Only `numberProvEvents` writes `ord` | `state/prov-events.ts` | Two recorders and 1,000 facts. `prov-events.test.ts`: two callers at one time, at two isolation levels |
| I7 | No code deletes a row | `state/purge-analysis.ts` (its comment) | A purge, then the number 3, and a report again adds no leaf. `purge-analysis.test.ts`: the rows stay |
| I9 | The first stored fact stays, and a debug record says that a fact came again | `insertProvEvents`, `insertInto` | Another time gives the first content, and one record |
| L1 | `record` gives `ok` only after each row is stored, or after one error record for a row that the table refuses. `err` says that not all rows are stored, because a stop ended the wait | `insertOrWait`, `keep` | A database that is away three times. A stop during the wait |
| L4 | A rollback leaves no row, a commit leaves one | `recordIn` | The two |
| L5 | A refused row never fails an act, and it costs no other row. An error that can pass fails the act | `keep`, `insertIn` | A constraint that refuses each row, and one that refuses one row of three. An act whose lock does not come in time, and two acts in a deadlock |
| L6 | A wait only for an error that a later try can pass | `isTransient` | Each code and each class, a constraint, a `RangeError`, a stop during the wait. A real role with no login, and a real role with no right to connect |
| L8 | A refused entry is a gap, and its content stays | `recorder.ts` | A conflict in the middle of three. A refusal after another process sent the row |
| L9 | No answer of the host stops another row or analysis, and an analysis that failed waits for the next pass | `recorder.ts` | A log that never answers or that throws for one analysis. A log that is away, and new facts |
| L10 | Each part of a large content is an entry, and the row waits until the log has each one | `recorder.ts` | A content of more than one request. A log that goes away between two requests. A refusal of the last part |
| L12 | A row goes again until the log has it, and the entry is the same one | `recorder.ts` | An answer that gets lost. A stop with a log that is away, then a second recorder |
| L14 | The analysis id is a lowercase UUID | `recorder.ts` | The analysis `a-1` |
| L15 | The recorder stops after the producers and before the pool, and nothing goes on after its limit | `runtime/boot.ts`, `answerOf`, `send` | `boot.test.ts`: a background call that reports facts during the drain. A stop with a log that never answers, an answer after the limit, and one analysis more than a group |
| L16 | A host that is lost during the numbering leaves no lock, and the numbering leaves no setting on the connection | `numberProvEvents` | `prov-events.test.ts`: no message after the one with the numbers, and then an insert of the same `eventId`. The settings after a success and after an error |
| L17 | The signer gets 8 requests at one time whose limit is not over, for all analyses together, and none for a page after its first failure | `signed` | 32 facts of two analyses. A signer that hangs, with 128 facts of two analyses |

**Access.** Only the harness writes the table. The log store of the host has its own credential for appends, and no session of a person goes to it. Thus the end of a login loses nothing.

**Copies.** None. The set of the analyses with a new fact, and the set of the ones that failed in this minute, are hints: when they are lost, the pass of 60 seconds finds the rows.

**Concurrency:**

| Pair | Result |
| --- | --- |
| Two inserts of one `eventId` | One row. The second insert waits for the commit of the first one, for that key only |
| Two lists with common facts in two orders, in two transactions | A deadlock is possible. `record` tries again. In an act, one of the two acts fails, and no fact gets lost. A caller of `recordIn` gives the facts that another writer also has in the order of their ids |
| An insert of a known `eventId`, and the numbering of its row | The insert waits for the end of the numbering, which is one message. Then the first row stays |
| Two processes send one analysis | The numbers come one process after the other. The entries can go two times, and the log keeps one |
| A process makes a gap of a row, and another one also | The first reason stays, and the two send the same gap |
| An insert during a pass | The next pass sends it |
| A purge and any other operation | No relation: the purge does not touch the table |

## Risks / Trade-offs

- [The adapter of a host gives `refused` for a defect of the host] → each entry of that time becomes a gap for ever. The type says which defects count, the contents stay in the table, and each one writes an error.
- [A restore of the database to an earlier time] → the numbers after that time come a second time, and the reader of the log shows it. No code can repair it. An operator restores the log and the database together.
- [The table grows for ever] → a sent entry has no content. Only a row that became a gap keeps one. A sent row has 640 bytes with its indexes after a full `VACUUM`, about 1,300 with the vacuum of the server, and 3,400 directly after a run, because each row has three versions.
- [A purge leaves the content of the waiting rows and of the gaps] → the log gets the waiting ones, and no code reads the content of a gap. The contract of the purge names the two.
- [One content is very large] → all its parts are signed before the first request, thus the memory holds about three times the content. The delta is in the memory already when the act reports it.
- [An insert waits for a database that is full] → so does each other write of the harness.
- [An analysis whose log is closed for ever has facts that wait for ever] → one request each minute, and no loss. A host needs an answer that says `closed`. It comes before the first host turns the recorder on.
- [The search of a pass reads the dead entries of the index of the waiting rows until the vacuum of the server] → 35 ms for each pass beside 3.7 million rows. A fixed threshold makes the server read each index in full after each 50,000 dead rows.

## Migration Plan

One additive migration makes an empty table. An older process does not know the table and is not affected. A rollback of the code leaves the table with no effect.
