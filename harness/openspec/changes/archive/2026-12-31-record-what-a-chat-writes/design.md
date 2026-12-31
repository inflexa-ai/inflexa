# Design

## Context

The recorder is there, and the run and the step use it. `record(facts)` waits until the database has the facts, and `recordIn(client, facts)` keeps them in the transaction of an act. The fact types of a chat exist in `event-map.ts` and have no caller.

The old provenance of a chat comes from the record of a tool call, which the loop folds after the reply. That record gets lost for a call that moved to the background, for a call that a stop cut, and for a nested call that ends after its script.

## Goals / Non-Goals

**Goals:** each file that a chat writes or downloads has an entry with its turn, its call, its person, and its model, or the log has a gap. A crash at each place changes none of these facts.

**Non-Goals:** the scripts and the reads of a chat. The facts of a report. A change of the old provenance. The tools of an embedder that write files.

## Decisions

### The place of an act keeps its fact

The writer of a file keeps `turn_file_written` after the rename and before it gives its result. One place then covers a write in a turn, in the background, in a script, and in a script that a stop cut.

*Alternative:* one wrapper around the record of each call, with a function for each tool. It needs a new hook on `Tool`, and it inherits each case where the record gets lost.

### An act with a transaction gives its fact into it

The four acts with a transaction get one optional function, `also(client, ...)`. It runs in the transaction when the act occurred. Thus no module of a table knows the provenance: the ledger of the downloads, the end of a background call, the sweep of the background calls, and the create of a thread. A download whose files have no key has no row in the ledger, and its `also` then runs alone in a transaction.

### The turn comes from the loop

`ToolContext.turn` holds the id of the workflow of the loop and the start of the call. The loop reads the id in the body, because a call that can move to the background runs outside the context of DBOS. The root turn that such a call keeps is another id for a sub-agent. A nested call of a script has the `turn` of its script. A loop outside a workflow has no `turn`, and a fact of it is a defect that throws.

### Each turn says the start of a conversation

The name is `session:T/created`, and the content comes from the row of the thread: its person and its `created_at`. Thus a later one is a copy, and the store drops it. The durable step `chat-turn.prepare` reads that row in each turn, thus it keeps the fact. A wake turn and a recovery run the step too. *Alternatives:* the fact only in the transaction of the create, but a host can make a conversation with its own store, and then the log never gets it. The fact at the open of a turn, but nobody opens a wake turn.

A report session keeps its fact in the transaction of its row, because its model is known only there. A report session from before the log has no such fact, because nobody knows its model.

### A crash of a write gives the fact, and a lost call gives a gap

DBOS runs a step again after a crash. The second run of `write_file` writes the same bytes, and the fact has the same name. The second run of `edit_file` finds its own result and writes nothing, thus it keeps the fact from its stored intent. When it finds other bytes, nobody knows if the first run wrote the file, thus it keeps a gap.

A script can end before a nested write, because the VM does not wait for a call with no `await`. DBOS then keeps the result of the script, and a crash before the fact loses it for ever. Thus the script waits at its end for each execution of a tool that writes files.

A script that runs again can take another path, because it sees the files of its first run. Thus a write of the first run can have no second one. The file of the script is on the disk before the script starts. When it is there already with the same text, the script keeps a gap for its call.

No step runs a background call again. The sweep that ends the call keeps the gap in its transaction, and so does the stop of a call with no live process. Only a tool that writes files gets a gap. The list of these tools has one owner beside the facts, and the type of the tool in a fact comes from it. Thus a new writer does not compile before it is in the list. `run_template` and `execute_command` are in it because the mutator has their names, and they never run in the background.

### An error of the recorder has no reader

`record` gives an `err` only when the recorder stopped before the database answered. The recorder stops after DBOS and after the drain of the background calls. Thus no step keeps the output of such a call, and the recovery runs it again. On a host with a log, a background call that writes files and that is still there after the drain writes no end. Thus its row stays `running`, and the next sweep keeps the gap. *Alternative:* a class of errors that each layer of the loop passes through. It adds a path that only a shutdown with no database uses.

## The responsibility map

The rows of the archived designs of `provenance-recorder` stay. These rows are new.

| # | Rule | Place | Test | Findings |
| --- | --- | --- | --- | --- |
| W1 | A call has the turn of its loop and its own start, which is the time when it gets its turn to run. A sub-agent has its own turn. A nested call has the turn of its script and its own start | `ToolContext.turn`, `src/loop/tool-adapter.ts`, `runTool` in `run-script.ts` | A call in its turn, one that moved, a sub-agent, a nested call that starts later than its script, a call that waits for another one. One call id in two turns gives two facts | K1, K4, K8 |
| W2 | One function makes the common part of a fact from the call. A call with no turn or no thread throws | `src/provenance/turn-call.ts` | A chat, a sub-agent, a call with no turn | |
| W3 | Each write of a chat keeps `turn_file_written` after the rename and before the notice of the file. A call that can have no fact throws before its file lands, also a download. A script does not end before a write that it started, also of a derived file. A script that runs again keeps a gap, because it can take another path | `createSessionWorkspaceMutator`, `execute` in `download.ts`, the end of `run-script.ts`, `saveScript` in `scratch.ts` | `write_file`, `edit_file`, a write in a script, in the background, in a script that a stop cut after the write, and with no `await` in a script: the result of the script comes after the fact. A derived file with no `await`. A write and a download with no turn. A second run of a script | C3, T2, K12, D14, C16 |
| W4 | A second run of `edit_file` looks at its intent before each other outcome. It keeps the fact and gives the notice when it finds its own result. In each other state it keeps a gap, but not when the file has its old bytes | `src/tools/workspace/edit-file.ts`, `keepEarlierRun` | A crash after the rename. Then another writer, a removed file, or a link out of the folder | C1, C2, D1, K2 |
| W5 | A download keeps its facts in the transaction of the ledger, one for each 1,000 files, with each placed file, also one with no key. With no row, the fact is alone in its transaction. The position of the request is in it | `publish` in `download.ts`, `writeDownloads` | A rollback has no fact. Two addresses with one file. An archive with 1,001 files: two entries. A file with no key. No key at all. In a step, the scope of the run | |
| W6 | After the first move of a file into the folder of the project, each end of the job with no fact gives a gap, in the scope of the chat or of the run, also when the partial folder stays. Only a host that answers for each file ends this state | `runJob` in `download.ts`, `call_interrupted` in `event-map.ts` | The ledger fails, in a chat and in a step. The question for the keys fails. A later move fails, with a partial folder that nothing can remove. The host gives no answer, or a place for some files only. None: a conflict before the first move, and a host that takes no file | K3, K11, K16, C12, C13 |
| W7 | Each turn of a conversation says its start, from its row. A report session says it in the transaction of its row. No other thread has the fact | the step `chat-turn.prepare` in `chat-turn-workflow.ts`, `spawn-report-session.ts` | Three turns give one row. A conversation of the own store of a host. A wake turn. A rollback of a report. A turn in a report session from before the log has none | |
| W8 | A background call that lost its process gives `call_interrupted`, with the turn and the id of the tool call and not the id of the row, in the transaction that ends its row, when its tool writes files. A child gives none | `sweepInterrupted`, `endCall` from `stopCall` | A lost `write_file`. A lost lookup. A promoted child. A rollback of the sweep. A stop with no live process | |
| W9 | The list of the tools that write files has one owner. The facts, the mutator, and the ids of the tools take their names from its type | `src/provenance/turn-call.ts` | `@ts-expect-error` for a tool outside the list | K7 |
| W10 | No output and no end of a call that writes files is kept when the recorder stopped before its fact | the order in `src/runtime/boot.ts`, `drain` in `promote.ts` | A background write whose recorder stops: its row stays `running`, and the next sweep gives the gap. A lookup gets its end | D5, T1 |
| W11 | With no log, no insert and no other result. Two rules hold on each host: a script waits for the writes that it started, and a second run of an edit gives the notice of its file | each place | The tests of today do not change. A late end of a write after the drain | K5 |
| W12 | `turn_interrupted` is no fact | `event-map.ts` | The compiler | |
| W13 | From its first fact on, a transaction waits at most 10 s for each lock, and the server ends it after 30 s of silence. This is also true for each act that keeps a fact: a launch, the end of a run, a ledger, a thread, and the end of a call. The locks that the act takes before its first fact have the limits of the act | `insertIn` in `recorder.ts` | Two acts with one fact: the second one fails, and it does not commit | D4, T3, D12, C17, K14, T6 |

**Access.** A fact has the opaque user id of the session, never a name or an email. Only the owner of a thread opens it. The path of a file and the address of a download can hold what a person or a model wrote. The filter of the host and the removal of the secrets decide about the address, as for each entry.

**Copies.** None. No state in memory decides a fact.

**Concurrency.**

| Pair | Result |
| --- | --- |
| Two writes of one call with the same bytes | One name, and the primary key gives one row |
| Two turns of one conversation | The same content, one row |
| The sweep and the late end of a call | The row of the call has one winner. A gap takes no fact away |
| Two sweeps | The update marks a row one time. Each other writer of a gap of the same call keeps it alone in its transaction, thus the order of the gaps of a sweep cannot make a deadlock |
| A stop of a turn and a write that runs | The write goes on to its fact, because it does not look at the stop |

## Risks / Trade-offs

- A turn whose process is gone, and that a person then stops: a file that it wrote just before the crash has no fact and no gap → the stop cannot see that the process is gone. The old provenance has the same limit.
- A download lands, the process stops, and the source changes before the second run → the second run refuses, and the file has no row in the ledger and no fact.
- The process stops before the rename of an edit, and then another writer makes the same bytes → the second run of the edit takes the file for its own, and the log names the edit too. The edit gives this result today. A mark after the rename needs a migration, and the bytes of the entry are true.
- A stop of a turn waits at most 5 s for a call that runs. When the database is away for longer, and the process then stops, the write has no fact.
- A conversation with no turn has no entry → it has no act either.
- A call of a chat waits while the database is away → it cannot keep its own result then.
- A download of an archive holds the ledger of its folder for longer, because the facts are in the same transaction, and most of the time is the work of the process for the entries → only another download into the same folder waits. Measured on one Mac under load, PostgreSQL 18 with `fsync=off`: 1,000 files 156 ms (40 ms with no log), 50,000 files 5.1 s (2.1 s with no log). The longest time in which the process did no other work was 126 ms, and 552 ms in a second measurement under more load. With one entry for all 50,000 files it was 3.0 s.
- `write_file` keeps no intent. The process stops between the rename and the fact, and the second run cannot write (a folder at the path, a full disk) → the first write has no fact and no gap. A mark needs one more write to the database for each file.
- A script leaves its own file, and the file names the call and not the turn. A provider can give one call id two times in one conversation. When the code is also the same, the later script keeps a gap, and it lost nothing → a gap says that a file can be absent. The turn in the name of the file changes a path that the user sees.
- A download waits with no limit for the lock of its folder, as before → a limit of 10 s makes a second download fail when a large one runs.
- A script gets `ok: false` for a write that it did not wait for, also when the write lands during the end of the script → the script did not see the result. The log has the entry.

No question is open for the user.
