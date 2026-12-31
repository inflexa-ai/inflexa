# Tasks

## 1. The call

- [x] 1.1 Give `ToolContext` the member `turn` from the loop, also for a call that moves, for a sub-agent, and for a nested call of a script. Test W1.
- [x] 1.2 Write `turn-call.ts`: `turnCallOf(ctx)`, the scope of a call in a step, and the list of the tools that write files. Give the facts the type of the tool. Tests W2 and W9.
- [x] 1.3 Remove `turn_interrupted`. The compiler and the tests of `event-map` pass (W12).

## 2. The files of a chat

- [x] 2.1 The session mutator keeps `turn_file_written` after the rename. Run the tests of W3 first, and show that they fail.
- [x] 2.2 A script waits at its end for the writes that it started. Test: a write with no `await` and a slow store, the result comes after the fact.
- [x] 2.3 The second run of `edit_file` keeps its fact or a gap. Test W4 with a crash after the rename.

## 3. The downloads

- [x] 3.1 `writeDownloads` gets `also(client)`. Test: a rollback of `also` leaves no row, and a failure of the rows leaves nothing of `also`.
- [x] 3.2 `publish` keeps `files_downloaded` with the position of its request, in a chat and in a step. Tests W5.
- [x] 3.3 `call_interrupted` can be of a step. A failure between the project and the ledger keeps a gap. Tests W6, in a chat and in a step.
- [x] 3.4 Measure the transaction with 50,000 files, and write the time into the design.

## 4. The sessions

- [x] 4.1 `createThread` gets `also(client, thread)`, and the spawn of a report session uses it. Test the rollback and the opened session.
- [x] 4.2 The step `chat-turn.prepare` says the start of a conversation in each turn. Tests W7.

## 5. The gaps

- [x] 5.1 The sweep and `endCall` give the turn, the `tool_call_id`, and the analysis of each ended row to `also(client, calls)`. Test each query with a thread of each kind, and that the gap has the `eventId` key of the call itself.
- [x] 5.2 The sweep and the stop of a call with no process keep `call_interrupted`. Tests W8.
- [x] 5.3 A call that is there after the drain writes no end. Test W10.

## 6. The wiring

- [x] 6.1 `assembleCoreRuntime` gives the recorder to the conversation agent, the downloads, the background calls, and the turns. Test with the real assembly: a chat that writes a file gives one row, and a host with no log gives none (W11).
