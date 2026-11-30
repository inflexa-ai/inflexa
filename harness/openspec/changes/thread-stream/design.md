# Design

## Context

- DBOS writes a stream only from its own workflow, and a reader can start at an offset (`src/loop/chat-stream.ts:236-240`, `readStreamOffset`). `readChatTurn` never takes an offset from the caller.
- The turn record `cortex_thread_turns` has the key `(thread_id, start_seq)` and no turn id (baseline migration :306-319). The origin column exists since the inbox change.
- The signal channel has the targets `turn:<id>` and `call:<id>` only (`src/inbox/signals.ts`, `src/background/promote.ts:223`). The in-process hub is keyed by turn.
- The inbox item has the states `new`, `taken`, `withdrawn`, with `taken_by_turn` and `taken_at_step`. `open` already uses the message id of the host as the item id (`chat-turn-workflow.ts:371-430`).
- The call row holds `state`, `deadline_at`, `short_id`, `ended_reason`, which `Work` does not expose (`src/app/work.ts:47-63`).
- The clients: Flamme and the TUI talk to the CLI server; Lumen talks to Cortex. Each models one live turn, keys messages by place, and polls for a turn. Himmel takes the harness from npm.

## Decisions

### D1. The thread stream is a merge of the turn index and the turn streams

`readThread` reads the turn records of the thread in `start_seq` order, with `turn_id` as the key. A turn opens its record only at its first write, thus the reader also reads the claim of the thread (`active_turn_id`). A claimed turn with no record is the latest turn. For each turn the reader yields `turn-started` with the origin of the turn input, then the frames of the turn stream from the frame offset of the cursor, then `turn-ended`. When the record of a claimed turn lands, the reader maps it by `turn_id` and does not yield `turn-started` again. A turn that ends with no record gets `turn-ended` from its end frame. Between turns the reader waits on the thread signal, with a fallback read each 2 s.

Why: DBOS keeps one stream per workflow. A merge in the reader needs no second copy of the frames and no change of the turn. The claim shows a turn at its start, before its first model request ends.

### D2. The cursor is `{ turnId, frameOffset, frameIndex, shownChars, itemSeq, callSeq }`

Each event carries the cursor after it. `turnId` is the last turn that the reader started, or `null` before the first turn. `frameOffset` is the offset of a record of the stream of that turn, or `-1` after its `turn-ended`. `frameIndex` is the position of the last frame that the client got inside that record, or `-1` when the client got no frame of it. The position counts each chunk of the record that can give a frame. `shownChars` is the length of the text of the current model attempt that the client got. `after` continues from a cursor:

- the same turn from `frameOffset`, through the DBOS read by the workflow id, also for a turn with no record. The read skips the frames of that record up to and including `frameIndex`. A recovery can run the model step of the shown text again. The read then gives a `text-superseded` frame of `shownChars`. The read also merges each sub-agent child that a record before `frameOffset` named and that still runs.
- after a `-1`: the records after the record of `turnId`, or the claimed turn when `turnId` has no record or has the last record
- the items with `updated_seq > itemSeq`
- the calls with `updated_seq > callSeq`

The host puts the cursor in the SSE `id`, and `Last-Event-ID` gives it back.

Why: a client reattaches often, and a replay of the whole thread is not bounded. The turn id names a turn before its record exists, thus a reconnect inside such a turn replays nothing. A record can hold more than one frame, and a text delta is not idempotent. Thus the frame index prevents a repeat inside one record.

### D3. One thread signal target

`thread:<threadId>` goes out after the commit of: a turn record open, a turn record close, an item state change (put, take, withdraw, return), and a call row change. The reader subscribes to the target through the signal channel of the inbox change. The frames of a turn in flight come from the DBOS read, which has its own wait.

Why: the signal channel already crosses processes with a 1 to 2 ms delay. A thread target is one more string.

### D4. Item events give the delivery state

`item { itemId, kind, state: queued | taken | withdrawn | returned, turnId?, step?, cursor }`. `queued` on the put, `taken` with the turn and the step, `withdrawn` on a stop of the opener, `returned` on a remote stop. The client moves the message to its place at `taken`.

Why: the client cannot know at send time where the turn takes the message.

### D5. The background descriptor is a view of the call row

`{ id, shortId, kind: call | child, state: running | done | failed | canceled | interrupted, title, detail?, startedAt, deadlineAt?, endedAt?, toolCallId, turnId, endedInTurnId?, actions: stop[] }`. `title` is the tool name or the agent name, `detail` the summary when ended. `endedInTurnId` is the turn that took the end item, read from the item. `backgroundOf(threadId)` gives the running rows and the rows ended in the last 24 h, newest first, at most 50. The stream carries `background-item { item, cursor }` on each change.

Why: the clients draw a strip and a card state from a descriptor, and a new kind needs no client release.

### D6. The turn record names its turn

A `turn_id` column on `cortex_thread_turns`, written at the open. The reader maps a record to its stream with it. An old record with no turn id is never yielded, because a reader starts at the turn in flight or at the next turn.

### D7. `open` returns a disposition, the host returns no stream

`open` keeps its shape and takes the message id of the host. The host answers the POST with `{ messageId, turnId, disposition: started | queued }`. The client reads the thread stream for the frames. A resend with the same message id gives the same answer, because the put is `ON CONFLICT DO NOTHING` and the claim is idempotent on the turn id.

## Risks

- [A reader of a long thread replays many turns at its first open.] → The host sends the cursor of the latest turn in the page response, and the client opens the stream from there. The stored page carries the history.
- [Two readers of one thread on one process.] → Each reader has its own cursor and its own subscription. The signal fan-out is in-process.
- [A turn record with no `turn_id`.] → The reader never yields it (D6). No migration of old records.

## Defaults

- The fallback read of a thread reader runs each 2 s.
- `backgroundOf` gives at most 50 items, ended in the last 24 h.
