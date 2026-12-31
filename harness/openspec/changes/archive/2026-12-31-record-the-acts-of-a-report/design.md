# Design

## Context

The facts `report_block`, `report_title_set`, `report_derivation_run`, `report_previewed`, and `report_version_recorded` exist in `event-map.ts` with their names, and they have no caller. `session_created` of a report session is complete.

The edits of a draft and `write_derived` are script tools. Thus the context of such a call has the id of the nested call (`c1:2`) and the turn of the script.

Four rows of the database hold the acts:

| Act | Row | Statement today |
| --- | --- | --- |
| an edit, the title | the document of the session | a compare-and-swap. With a key of the call: in one transaction with the stored result |
| a derived table | the list of derivations of the session | one statement on the pool |
| a preview | the saved view of the session | one statement on the pool |
| a version | `cortex_report_versions` | one statement on the pool |

## Goals / Non-Goals

**Goals:** each act of a report has one entry, or it did not occur. Each file that stands behind a preview, a look, or a version has a read. A second run of a call does its act one time.

**Non-Goals:** the content of a block in an entry: the entry has the id and the kind. An entry for a person who opens a report. A change of the old provenance.

## Decisions

### The fact is in the transaction of the row of its act

Each of the four writes takes an optional `also`, as `createThread` and `writeDownloads` do. It runs after the statement, only when the statement did the act, and its `err` rolls the act back. Without `also`, the log adds no transaction.

- `persistDocument`: `also` is a member of `call`. A fact needs the key of a call, and this form cannot give a fact without one.
- `appendDerivation` and `saveRenderedView`: a last parameter.
- `record` of the versions: `also(client, ref)`, because the fact has the id of the version and `replaced`, and only the statement knows them.

*Alternative:* `recorder.record` after the act, as a read does it. A crash between the two loses the fact when the second run ends in another way, for example a preview whose source went away. The person saw that preview. `saveRenderedView` is a small statement, thus the one rule for all acts costs one parameter.

### One function makes the facts of an edit

`land` has the list of the acts already (`events(previous, next)`), for the old event. One function gives the fact of an act. The fact of a block has the kind that the old event has: after a change the new one, and for a removal the one before.

Only a removal has a list of its own for the facts. The old event names the block that the call removed. The facts name also each block in it, as the facts of an add do. Else a reader of the log finds a block that came and never went away.

`turnCallOf(ctx)` runs before the write. A call that can have no fact throws there, before its act.

### A second run keeps no second fact

The names have the call and the block, or the session and the table, and the first content of a name stays. A second run that finds its stored result keeps nothing, because the fact is in the transaction of that row. A script whose edit or derived table landed does not run again. A second preview and a second version write their rows again, and the table refuses the second fact with the same name. The recovery of a turn runs its call again before each later call of the thread, and a call that moved to the background never runs again. Thus a second run cannot write over a later version.

### The resolver says each file that it opened

`ReportResolverScope` gets the required member `onRead`. The production resolver calls it for each file that is `ready`, with the version, the size, and the SHA-256 of the whole file, which it has for the compare with the pin. An answer of the cache of the process counts too: the agent gets the content, and the cache serves a hash only for the version that it came from. `readFigure` opens a file that the resolver hashed in the same call. It gives the bytes only when they have the digest of the pin, thus the read of the resolver is true for them. When the file changed between the two, the agent gets no content of it, only that it changed. Thus `readFigure` says nothing more. The four tools run inside `recordingReads`, and `turnFiles` keeps the reads.

The read of a host for a person (`app/report-reads.ts`) gives an `onRead` that keeps nothing, because no agent gets the content.

`list_pinned_artifacts` reads the first bytes of a delimited table, or the footer of a Parquet file. It says these bytes and their digest, for each file whose columns, or their count, the agent gets.

### The key of a report tool is the turn and the call

`callKeyOf({ turnId, callId })` gives the key: the name of the call in the log, and the pair that the background calls use. It stays the same in a recovery, in a step and outside of one, and it separates the nested calls of a script. `ctx.turn` is absent only outside a workflow, where nothing runs again. Then the key is absent too, as today.

- `start_report_session`: the id of the child is the UUIDv5 of the key.
- The edits: the key of the stored result. For an edit of a script, the key of the script.
- `record_report_version`: the id of the version is the UUIDv5 of the key.
- `write_derived`: the record had the id of the call only. Some providers give one id again in a later turn. Then the second table was never written, and the call gave the first one. The record has no id of a call now, because a script whose table landed does not run again.

### A script that changed the session does not run again

A crash runs a script again as a whole, and the session has the changes of its first run: the edits of the draft, and the derived tables. A second run can read them, take another path, and leave out an edit with no error. The harness cannot repair this for a script: it does not know which of its reads came from its own work.

Thus each run of a script claims the session before it starts. A script has one row in `cortex_authoring_results`, with the key of the `run_script` call. The row holds the random id of one run, and the list of what the script changed. The claim is one statement: it writes the id of the new run into the row, and it gives the list. When the list has a change, the script does not run, and the call fails with the list. The agent reads the report and makes the rest in a new call. A second run then only starts when the first one changed nothing. From then on the first one changes nothing more.

- Each edit and each derived table appends its line to the row, in the transaction of the act, only when the row has the id of its run. Else the act rolls back, and the call in the script fails. Thus the lock of one row decides between two runs: a change landed before the claim, and the second run does not start, or the claim came first, and the change does not land. This needs no assumption about the first run. It can be dead, or its process can still live, for example behind a network partition when a host recovers the turn in another process.
- The claim takes the row also when the list has a change. Thus the list in the error is complete, because an earlier run that still lives changes nothing after it.
- The failure is an error of the call. The agent always sees it, because no script code runs that can catch it.
- When the claim fails, nobody knows what an earlier run changed. The script does not run, and the error tells the agent to read the report first. A new call has a new key, thus no claim stops it.
- The refused script keeps its entry with `ok: false`, because the entry of a script comes at its end and the first run did not have one. The gap `call_interrupted` says that the reads of the first run are not known. When the claim fails, the script keeps no entry, because the first entry of a call stays and a later run can still do its work.
- The notice of a derived table (the copy of the host) comes before its record. No second run can give it after a crash between the two.
- `refuseScript` is an optional member of the definition of an agent, because `run_script` does not know what a report is. The report agent gives it.

*Alternatives:*

- The second run gets the stored result of each edit at its place in the script, and each other call on the draft fails up to the last landed edit. Each form of this rule had a hole, because a place is right only when the script makes the same calls again: a lookup that fails, or a derived table, moves the places (C33, K19, K23, K24).
- A plain question before the script starts, and no id of a run. An earlier run that still lives can land its first edit after the question. Then both runs edit: two titles have one name in the log, and the log keeps the wrong one (D21).
- The result of each call of a script is stored, the reads too. Then no second run fails, but each read has a row, and `run_script` changes for each tool.
- All edits of a script land in one transaction at its end. Then a script does not see its own edits in the draft, and it cannot bind a table that it derived.

### A direct call gives its stored result

The input of a direct call is in the message of the model. Thus the second run of `start_report_session` or `record_report_version` has the same act, and its key needs no other part.

`edit_file` and `remember` are `inline`, thus they run in the step, and `durableStepKey` stays for them.

## The responsibility map

The rows of the archived designs of `provenance-recorder` stay. These rows are new.

| # | Rule | Place | Test | Findings |
| --- | --- | --- | --- | --- |
| Y1 | Each block that an `add_block` landed, or that a `remove_block` took away, has one fact, in the order of the document. A change, a move, and a title have one each. The fact is in the transaction of the document | `land` in `authoring-tools.ts`, `persistDocument` in `report-session-state.ts` | Each act, through a script. A section with two atoms: three facts. A change of the kind. A removal has the old kind. A removed section with two texts: three facts | K3 |
| Y2 | A refusal, a conflict, a persist that fails, and a duplicate have no fact | `also` runs only after the statement did the act | Each of them | |
| Y3 | A second run of a call does its act one time and has one fact. A second run of a script then only starts when the first one changed nothing. Thus no edit is lost in silence: the session is as after a run that never stopped, or the call fails and the session is as at the stop | For a direct call: its key, `replayed` in `authoring-tools.ts`, and the `eventId`. For a script: `refuseSecondRunOf` in `authoring-tools.ts`, asked by `run-script.ts` before the VM, and `claimScript` in `report-session-state.ts` | inflexa#1193: a real chat turn that stops after the commit, then recovers, for `start_report_session`, `add_block`, `remove_block`, and `record_report_version`. `report-script-rerun.test.ts`: random scripts of edits, reads, lookups that fail, and a derived table, with a fixed seed. Each one stops after each of its calls, runs again, and is compared with a run that never stopped. In a chat turn: a script that removes, adds, or replaces what it reads, one whose first edit is refused, one with a guard, one that tries a lookup again, and one that derives a table. A script that changed nothing runs again. One call id two times in one turn. The refused script has its entry and the gap, and a script whose claim failed leaves the entry to the later run (`script-facts.test.ts`). The report agent has the claim (`report-session-agent.test.ts`) | K31, K32, K1, K2, K4, K5, K17, K19, K23 to K27, C30, C31, C33, D11, D12, T10 |
| Y4 | A derived table has one fact in the transaction of its record: the table, the script, and each source with its pinned digest | `write_derived` in `script-tools.ts`, `appendDerivation` | A table with two sources. A duplicate name and an absent session: no fact | |
| Y5 | A preview has one fact in the transaction of its saved view. The view that a record saves has none, because the version has its fact | `preview-report.ts`, `saveRenderedView` | A preview. A conflict and a save that fails: no fact. A record after an edit of prose: one version and no preview | |
| Y6 | A version has one fact in the transaction of its row. `replaced` is the one of the first run | `record-version.ts`, `record` in `report-versions.ts` | A first version and a later one. A second run of the first one: `replaced: false` | |
| Y7 | `look_at_block`, `preview_report`, and `record_report_version` say each pinned file that they opened, with the version and the whole digest, also when the cache answers and when the call fails after its read. `list_pinned_artifacts` says the header or the footer of each file whose columns it counts | `identityOf` in `production-resolver.ts`, `list-artifacts.ts` | One test for each tool, with a table, a figure, and a derived table. The same call two times: the second one from the cache. A source that changed after the pin. The list `GIVES_PINNED` goes away | |
| Y8 | When the database cannot keep the fact, the act rolls back, and the agent gets an error. A fact that the table refuses for its content becomes a gap, and the act stands | `also`, `recordIn` | A lock on the table of the facts, for each of the four writes: the row did not change | |
| Y9 | With no log, the log adds no transaction, no question, and no other result. The transaction of an edit is there for its stored result or for its line, and the one of a derived table for its line, on each host | `also` is `undefined` | The tests of today. A pool that counts the statements, with a log and with none | |
| Y11 | From the claim of a later run on, an earlier run of the script changes nothing: no edit, no table, and no fact. Thus the log and the report agree, also when the first run still lives | The line of a change in `persistDocument` and `appendDerivation`, with the id of the run | `report-session-state.test.ts`: each order of a claim and a change, with a wait for the lock. `report-script-rerun.test.ts`: the second run starts at each call of a first run that still lives, and the first one goes on at a random call of the second one. The report and the answers are those of one run, and the acts in the log give the draft. `script-tools.test.ts`: two calls that lost their claim say each their own table | D21, K29 |
| Y12 | An agent never reads that it can make a script again without a look at what an earlier run did | The errors of `refuseSecondRunOf` and `scriptTakenOver` in `authoring-tools.ts` | `authoring-tools.test.ts`: the claim that fails, the refusal, and a run that lost its claim | D22, D24, K33 |
| Y10 | The title is a text, thus the `PhiFilter` decides it. The id and the kind of a block are names | `entryText` in `event-map.ts` | A host that leaves texts out: the entry has no title (`event-map.test.ts`, "the texts of an entry", for each fact with a text) | |

**Access.** The person of a fact comes from the session of the call, by the opaque id. Each file goes through `ReadAccess`. An entry has no content of a report.

**Copies.** None. The fact and the row are in one transaction. The cache of the resolver holds a hash and rows for one version of a file, and it decides no fact.

**Concurrency.**

| Pair | Result |
| --- | --- |
| Two turns that change one draft | The compare-and-swap lets one win. The other one has a conflict and no fact |
| Two runs of one direct edit | The second one waits for the lock of the row. Its search for the stored result starts after the wait, thus it finds the result, and it keeps nothing. The transaction is `READ COMMITTED`, also on a host with a stricter default (D14) |
| Two runs of one script | The last claim has the session. When an earlier run changed it, the last run does not start. The next change of the earlier run fails in each case, with no fact. Each run that ends gives the entry of the script. The first one stays, and the gap `call_interrupted` says that another run was there |
| A claim and an open change of an earlier run | The claim waits for the change, and gives it in its list. A change that waits for a claim fails |
| A claim and a purge | The claim holds the row of the session, thus no row of a script stays after the purge |
| Two first runs of one record | One version and one fact. The second one meets the primary key and runs its statement one more time (D15) |
| A purge and an open edit | The purge waits for the edit at the row of the session. It deletes the stored results after the sessions, thus none stays (D13) |
| Two derivations of one name | One record and one fact. When a script in the background and a script of a later turn derive one name at the same moment, the file can have the bytes of the one that lost. The Risks have it |
| Two records of one session | One row. The second one says `replaced`, and each call has its fact |
| A preview and an edit | The save compares the draft. A conflict has no fact |

**A crash.** Before the commit: no act and no fact. After the commit and before the result: the act and its fact, and the second run adds none.

## The cost

A report with 100 pinned tables, on a local Postgres, with the resolver, its cache, and the questions of `turnFiles`. Each cell has the median of the calls in each of two rounds.

| Call | No log | With a log |
| --- | --- | --- |
| an edit (200 calls) | 1.8 and 2.8 ms | 4.0 and 4.4 ms |
| a preview (40 calls) | 4.0 and 5.7 ms | 23.9 and 23.6 ms |
| a version (40 calls) | 4.5 and 5.4 ms | 22.7 and 27.5 ms |

A preview or a version keeps one fact for each file, thus the time grows with the count of the files, at about 0.2 ms for each. A listing of 200 pinned tables, the most that one call reads, takes 8 and 14 ms with no log, and 42 and 55 ms with a log (the median of 40 calls, in each of two rounds).

The claim of a script takes 0.3 ms on each host (the median of 300 calls, in each of two rounds, on 1,000,000 rows). It adds one row for each script of a report session, also for a script that changes nothing, of about 500 bytes with its indexes.

The facts of one call are one insert, with at most 2.3 kB for each file. The agent writes a block for each file that a report shows, thus the size of the document bounds the insert.

## Risks / Trade-offs

- The list of the edits of a script stays until the purge of the analysis. 100 adds of a text in one script store one row with 2,152 characters, for a document of 36,179. The result of a direct edit lists the blocks of the container that it changed, thus it is larger. No agent has a direct edit. → No fix here.
- A crash in the middle of a script that changed the session → the agent gets an error with the list, and makes the rest in a new call. This is also so for a script of plain edits, and for one that only derived a table. The session keeps each change that landed.
- A first run that lost its claim can still read the session, and see what the second run changed. When it changes nothing itself, or when its script catches the error of its change, the script ends with no error → the call list of the script names each call that failed. The session has the changes of the second run, thus nothing is lost.
- The last claim has the session, and not the last start. A first run that stopped before its claim can thus take the session from the run that the host started again. The agent then reads that its run can change nothing more, while the other run still works, and that run can change what the agent makes in a new call → the report and the log agree. Two scripts of two calls can do the same today (K34).
- The first run that ends gives the entry of the script. When a run that lost its claim ends first, the entry has its reads and its outcome, and the reads and the charts of the later run are absent → each edit and each table keeps its own fact, and the gap `call_interrupted` marks the call (K36).
- A script in the background can lose its lease while its process lives. The agent reads that the call was interrupted, and the script can go on until its next renewal that the database answers, a third of the lease (20 s by default). A new call has a new key, thus no claim stops it → as before this change (K35).
- A write of a script that is not in the session, for example a chart in the scratch directory, does not stop the second run → the second run writes the same file, or it gets the refusal of a name in use, as before this change.
- The old provenance gets the event of an edit or of a derived table directly after the commit. When the host stops between the two, no second run gives the event → the log has the fact in the transaction of the act.
- A second run of a version or a preview looks at its sources again. When they changed after the first run, its answer says what is true now. The row and the entry of the first run stay (C26, C27).
- The entry of a refused script names no table. The entry of each table names its script by the digest.
- The old provenance gets no `run-script` event from a refused script, and the person gets no card for the table that its first run derived → the event and the card come from the end of a script, and no script ended. The report has the table (K30).
- The answer of the claim can get lost after its commit. Then the row has the id of a run that never starts, and an earlier run that still lives stops → no change is lost or made two times, and the next claim gives the full list.
- The answer of a `COMMIT` can get lost. Then the act and its fact can stand, and the agent reads that nothing landed. A single statement has the same doubt today, and the log stays true.
- With a log, a preview and a version have a transaction. A derived table of a script has one on each host (0.85 ms, 0.33 ms before). When the host is lost between the act and the commit, the server ends its session after 30 s with no statement. Another call of the same session waits for a maximum of 10 s, and then it fails with an error that can pass later.
- No host can edit a draft or record a version: only the tools of the report agent write, and the harness exports only reads. A host that gets such a way later must give the fact a person or a call. That is a new row in the table of the events.
- The process stops after a version landed and before its reads are kept, and then a pinned file changes → the second run says the new version of the file. The version keeps the pinned digests in its own row, and the previews and the looks before it have the first version.
- A look at one block says each file of the report → the view is built as a whole, and the call read each of them.
- Each edit of a draft in a chat has a transaction and a row for its result now, also with no log → this is the guard that inflexa#1193 found with no effect.
- Two scripts, or two runs of one script, derive one name at the same moment → the append lets one win, but the other one can have replaced the file before it lost. Then the pinned digest does not match the file, and the report refuses the table as changed. The log has the bytes that each of the two scripts wrote, thus no entry is wrong. The race exists today, with no log. The copy of the host can now also have the bytes of the one that lost, because the notice comes before the record.
- A script of an earlier release has no row → a script that changed the session under that release and runs again under this one is not stopped. It behaves as before this change, one time for each upgrade.

No question is open for the user.
