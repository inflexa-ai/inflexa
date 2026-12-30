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

The four acts with a transaction get one optional function, `also(client, ...)`. It runs in the transaction when the act occurred. Thus no module of a table knows the provenance: the ledger of the downloads, the end of a background call, the sweep of the background calls, and the create of a thread.

### The turn comes from the loop

`ToolContext.turn` holds the id of the workflow of the loop and the start of the call. The loop reads the id in the body, because a call that can move to the background runs outside the context of DBOS. The root turn that such a call keeps is another id for a sub-agent. A nested call of a script has the `turn` of its script. A loop outside a workflow has no `turn`, and a fact of it is a defect that throws.

### Each open says the start of a conversation

The name is `session:T/created`, and the content comes from the row of the thread: its person and its `created_at`. Thus a later one is a copy, and the store drops it. *Alternative:* the fact only in the transaction of the create. A host can make a conversation with its own store, and then the log never gets it.

A report session keeps its fact in the transaction of its row, because its model is known only there. A report session from before the log has no such fact, because nobody knows its model.

### A crash of a write gives the fact, and a lost call gives a gap

DBOS runs a step again after a crash. The second run of `write_file` writes the same bytes, and the fact has the same name. The second run of `edit_file` finds its own result and writes nothing, thus it keeps the fact from its stored intent. When it finds other bytes, nobody knows if the first run wrote the file, thus it keeps a gap.

A script can end before a nested write, because the VM does not wait for a call with no `await`. DBOS then keeps the result of the script, and a crash before the fact loses it for ever. Thus the script waits at its end for each execution of a tool that writes files.

No step runs a background call again. The sweep that ends the call keeps the gap in its transaction, and so does the stop of a call with no live process. Only a tool that writes files gets a gap. The list of these tools has one owner beside the facts, and the type of the tool in a fact comes from it. Thus a new writer does not compile before it is in the list.

### An error of the recorder has no reader

`record` gives an `err` only when the recorder stopped before the database answered. The recorder stops after DBOS and after the drain of the background calls. Thus no step keeps the output of such a call, and the recovery runs it again. A background call that is still there after the drain writes no end, thus its row stays `running`, and the next sweep keeps the gap. *Alternative:* a class of errors that each layer of the loop passes through. It adds a path that only a shutdown with no database uses.

## The responsibility map

The rows of the archived designs of `provenance-recorder` stay. These rows are new.

| # | Rule | Place | Test | Findings |
| --- | --- | --- | --- | --- |
| W1 | A call has the turn of its loop and its start. A sub-agent has its own turn, and a nested call has the one of its script | `ToolContext.turn`, `src/loop/run-loop.ts` and `tool-adapter.ts` | A call in its turn, one that moved, a sub-agent, a nested call. One call id in two turns gives two facts | |
| W2 | One function makes the common part of a fact from the call. A call with no turn or no thread throws | `src/provenance/turn-call.ts` | A chat, a sub-agent, a call with no turn | |
| W3 | Each write of a chat keeps `turn_file_written` after the rename and before the notice of the file. A script does not end before a write that it started | `createSessionWorkspaceMutator`, the end of `run-script.ts` | `write_file`, `edit_file`, a write in a script, in the background, in a script that a stop cut after the write, and with no `await` in a script: the result of the script comes after the fact | |
| W4 | A second run of `edit_file` that finds its own result keeps the fact again. One that finds other bytes keeps a gap | `src/tools/workspace/edit-file.ts` | A crash after the rename. A crash after the rename and then another writer | |
| W5 | A download keeps its fact in the transaction of the ledger, with each placed file, also one with no key. With no row, it keeps it alone. The position of the request is in it | `publish` in `download.ts`, `writeDownloads` | A rollback has no fact. Two addresses with one file. A file with no key. No key at all. In a step, the scope of the run | |
| W6 | After the project took the files, a failure before the ledger gives a gap, in the scope of the chat or of the run | `publish` in `download.ts`, `call_interrupted` in `event-map.ts` | The ledger fails, in a chat and in a step. The question for the keys fails | |
| W7 | Each open of a turn of a conversation says its start, from its row. A report session says it in the transaction of its row. No other thread has the fact | `openThread`, `spawn-report-session.ts` | Two opens give one row. A conversation of the own store of a host. A rollback of a report. A planner has none | |
| W8 | A background call that lost its process gives `call_interrupted`, with the turn and the id of the tool call and not the id of the row, in the transaction that ends its row, when its tool writes files. A child gives none | `sweepInterrupted`, `endCall` from `stopCall` | A lost `write_file`. A lost lookup. A promoted child. A rollback of the sweep. A stop with no live process | |
| W9 | The list of the tools that write files has one owner, and the facts take the name of their tool from its type | `src/provenance/turn-call.ts` | `@ts-expect-error` for a tool outside the list | |
| W10 | No output and no end of a call is kept when the recorder stopped before its fact | the order in `src/runtime/boot.ts`, `drain` in `promote.ts` | A background write whose recorder stops: its row stays `running`, and the next sweep gives the gap | |
| W11 | With no log, no insert, no other result, and no wait | each place | The tests of today do not change | |
| W12 | `turn_interrupted` is no fact | `event-map.ts` | The compiler | |

**Access.** A fact has the opaque user id of the session, never a name or an email. Only the owner of a thread opens it. The path of a file and the address of a download can hold what a person or a model wrote. The filter of the host and the removal of the secrets decide about the address, as for each entry.

**Copies.** None. No state in memory decides a fact.

**Concurrency.**

| Pair | Result |
| --- | --- |
| Two writes of one call with the same bytes | One name, and the primary key gives one row |
| Two opens of one conversation | The same content, one row |
| The sweep and the late end of a call | The row of the call has one winner. A gap takes no fact away |
| Two sweeps | The update marks a row one time |
| A stop of a turn and a write that runs | The write goes on to its fact, because it does not look at the stop |

## Risks / Trade-offs

- A turn whose process is gone, and that a person then stops: a file that it wrote just before the crash has no fact and no gap → the stop cannot see that the process is gone. The old provenance has the same limit.
- A download lands, the process stops, and the source changes before the second run → the second run refuses, and the file has no row in the ledger and no fact.
- The process stops before the rename of an edit, and then another writer makes the same bytes → the second run of the edit takes the file for its own, and the log names the edit too. The edit gives this result today. A mark after the rename needs a migration, and the bytes of the entry are true.
- A stop of a turn waits at most 5 s for a call that runs. When the database is away for longer, and the process then stops, the write has no fact.
- A conversation with no turn has no entry → it has no act either.
- A call of a chat waits while the database is away → it cannot keep its own result then.
- One entry holds each file of a request → the time with 50,000 files is a task.

No question is open for the user.
