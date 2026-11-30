# Proposal: the thread stream

## Why

A client reads one turn at a time today. `ChatTurns.read(turnId)` streams one turn, and the CLI route and the Cortex route both open the stream of the turn that the POST started. With the thread inbox, a turn can start without a POST: a wake turn starts from an item, and a message that a stop left behind starts its own turn. A second message goes into the inbox and the client gets `queued`, but the client has no event that says when the turn took it. A background call ends after its turn, and no stream carries that end. The clients find a new turn only through a poll of the work list every 5 to 15 s, and each reattach replays the whole turn from its start.

The TUI, Flamme, and Lumen all need one stream per thread that stays open across turns, that a client can resume from a cursor, and that carries the delivery state of each message and the state of the background work of the thread. This change gives that stream in the harness. The CLI, Cortex, and Himmel changes build on it.

## What changes

- `ChatTurns.readThread(threadId, { after?, signal })` yields the events of a thread in order: a turn start with its origin, each frame of the turn, the turn end, each change of state of an inbox item, and each change of a background call. Each event carries a cursor. A read with `after` continues from that cursor.
- `cortex_thread_turns` gets a `turn_id` column, so the turn record names its workflow, and a reader maps a turn record to its stream.
- A thread signal `thread:<threadId>` goes out at each turn start, turn end, item state change, and background call change. The reader of a thread wakes on it. A fallback read runs on a timer.
- `ChatTurns.open` takes the id of the message from the host, and it uses it as the id of the inbox item. A resend with the same id is a no-op. The host gives `{ messageId, turnId, disposition }` back, and no stream.
- A background item descriptor: `{ id, shortId, kind, state, title, detail?, startedAt, deadlineAt?, endedAt?, toolCallId, turnId, endedInTurnId?, actions }`. `ChatTurns.backgroundOf(threadId)` lists the live and recent items of a thread. The thread stream carries each change as an event.
- `ChatTurns.withdraw(threadId, messageId)` withdraws a queued message of a person: `withdrawn`, `not_new`, or `not_found`.
- `ChatTurns.interrupt(turnId)` stops the model request in flight for a queued message and sends it again with the message: `interrupted`, `sent` for a turn of a different process, `no_request`, or `not_found`.
- `ChatTurns.threadCursor(threadId)` gives the cursor before the turn in flight, or after the latest turn, for a client that reads the page of a thread first.
- `ChatTurns.attentionOf(threadId)`, `WorkSurface.attention(analysisId)`, and the `attention` event of the thread stream give why a thread waits for a person: `approval` or `results`.
- The thread stream gives a `call-part` event for each part of a promoted call, in order with the item and call events.
- The hook `onTurnStarted` of the host runs at the start of each turn. A throw fails the turn with the code `turn_start_refused`, and `holdWakeItems` holds each wake item of the thread.
- `credentialFor` can be async. The claim of a wake turn, the start of a turn, and the start of a sub-agent child await it and fill the cache of the process.
- `cortex_analysis_threads` gets the nullable thread mandate columns, with `setThreadMandate` and `readThreadMandate`. The harness only writes and reads them.
- An id of a different thread or text gives the refusal `message_id_in_use`. The turn id derives from the thread id and the message id.
- `cortex_inbox_items` gets `returned_at` and `withdrawn_cause`, thus an event gives `returned`, and a resend of a withdrawn message gives the true cause.
- The spec `conversation-run-awareness` loses "Run completion remains pull-only" in the later run change, not here.

**BREAKING**: `ChatTurns.read(turnId)` stays for one turn. A host that wants the live thread must use `readThread`. `OpenChatTurnRequest.messageId` is required. The CLI takes the new surface in the same release.

## Out of scope

- The CLI routes and the TUI (change `cli/fluid-chat`).
- Cortex: the logic of the thread mandate, the 202 on send, the thread stream route (a Cortex change). The mandate columns are in this change.
- Himmel (a Himmel change after a harness release).
- A pulse or push for threads that are not open on screen. The 15 s work poll stays for the sidebar marks.
