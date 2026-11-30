# Tasks

Base: the branch `feat/thread-inbox-and-background-calls` (the thread inbox and the background calls). Archive this change after `thread-inbox-and-background-calls`, because the MODIFIED delta of `work-pause` needs the base requirement of that change. Git: commit after each group with the sign-off option, limited to the paths of the group. No push.

## 1. The turn record and the offsets

- [x] 1.1 Add `turn_id` to `cortex_thread_turns` in a new migration, write it in `openTurnRecord`, and read it in `StoredTurnRecord`. Done when: the storage test shows the id on a user turn and on a wake turn, and an old record reads with a null id.
- [x] 1.2 Give `ChatTurns.read(turnId, { offset? })` the offset, and put the offset of each frame on the yielded event. Done when: the stream test reads from the middle and gets no earlier frame.

## 2. The thread signal and the item events

- [x] 2.1 Send the signal `thread:<threadId>` after the commit of a turn record open and close, of each item state change in `src/inbox/items.ts`, and of each call row change in `src/background/call-rows.ts`. Done when: the signal test sees one signal for each change from a second pool.
- [x] 2.2 Add an event sequence to the inbox items and the call rows (`updated_seq` from one sequence of the thread), so a cursor can name the last event. Done when: the migration test shows the columns and the index on `(thread_id, updated_seq)`.

## 3. The thread reader

- [x] 3.1 Add `ChatTurns.readThread(threadId, { after?, signal })` in `src/app/thread-stream.ts`: the turn records after the cursor, the frames of each turn from its offset, the item and background events after their sequences, the wait on the thread signal with the 2 s fallback, the end on abort. Done when: the tests show a wake turn live, two turns in order, a reconnect from a cursor with no repeat, a cursor at a turn end, and a reader in another process within 100 ms.
- [x] 3.2 Add the snapshot of the live background items at the start of a read with no cursor. Done when: the test shows the snapshot before the first turn event.

## 4. The descriptors and the open

- [x] 4.1 Add the background descriptor and `ChatTurns.backgroundOf(threadId)` in `src/background/descriptor.ts`, bounded by an index on `(thread_id, state, ended_at)`, at most 50, ended in the last 24 h. Done when: the test shows the running items first and the cap.
- [x] 4.2 Expose the state, the short id, and the deadline on `Work.call`, from the same descriptor. Done when: the work test shows them.
- [x] 4.3 Make `open` take the message id, make a resend a no-op with the same result, and carry the item id on `started`. Done when: the open test shows the no-op and the ids.

## 5. Integration

- [x] 5.1 Update the CLI composition root and the CLI server routes only as far as the typecheck needs (the CLI change does the rest). Done when: `cd cli && bun run typecheck` passes.
- [x] 5.2 Run `tsc -p tsconfig.build.json`, `bun run format`, and `bun test` one time. Done when: each passes.
- [x] 5.3 Update `harness/CLAUDE.md` and `harness/CONTEXT.md`: the thread stream, the cursor, the descriptor. Done when: the sections name the module and the cursor shape.

## 6. The parts of a call and the interrupt

- [x] 6.1 Give `cortex_call_parts` the thread and a value of the event sequence, add `partSeq` to the cursor, and yield `call-part` events in the order of the sequence. Done when: the test shows two parts after a promote as `call-part`, and a read from the first part gives the second.
- [x] 6.2 Add `ChatTurns.interrupt(turnId)`: with a new item in the inbox of the turn, abort the model request in flight at any point, supersede its partial text, take the items, and send the request again in the same recorded step. The tools continue. Done when: the test shows two provider requests, one recorded step, the first text superseded, and the message in the second request.
- [x] 6.3 Add `ChatTurns.threadCursor(threadId)`: the cursor after the latest turn record, with the latest sequences. Done when: the test shows a turn that ended between the read of the cursor and the open of the stream.
- [x] 6.4 Add the attention of a thread: `ChatTurns.attentionOf`, the `attention` event of the thread stream, and `WorkSurface.attention`. Done when: the tests show `results` for a held wake item, `approval` for a credential pause, and a message of a person clears `results`.
