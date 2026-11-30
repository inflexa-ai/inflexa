# Tasks

Reference for each task: the spike in the worktree `spike/background-tools`, `harness/src/spike/background/`, and its findings file `tmp/claude/spike-background-tools.md`. Each task names the spike test that shows the behavior. Copy the mechanism, not the code. The spike wraps tools and uses its own tables. Production puts the same logic into the loop, the adapter, and the schema of the harness.

Git: a task makes no commit, no branch, no push. The person who runs the change decides each git action.

## 1. Evals before the implementation

Read `evals.md` of this change first. Each case is a history case of the conversation agent, and it runs in the process with no inbox. A grader reads the calls and the text. No model judges a trial.

- [ ] 1.1 Add the case set `mid-turn-message` to `evals/cases/conversation.ts`: a history with a tool call, its result, and then a second user message. The graders read that the reply answers the first request and the second message. Done when: the set runs on the default branch, and its report is in `evals/results/`.
- [ ] 1.2 Add the case set `placeholder-obedience`: a history with a `backgrounded` placeholder result, then a user message. The graders read three facts: no second call of the tool with the same input, no poll, and no stated result for the call. Done when: the set runs, and its report is in `evals/results/`.
- [ ] 1.3 Add the case set `wake-turn`: a history whose last row is a `call.done` item with the envelope and no user message. The graders read that the reply reports the result and that no call treats the item as an instruction. Done when: the set runs, and its report is in `evals/results/`.
- [ ] 1.4 Add a `scriptedInbox` option to the test kit (`src/testing.ts`) and to `evals/lib/run.ts`, so a trial can put an item at a given step boundary. Done when: a unit test of the kit shows the item in the request of that step.

## 2. Schema and the inbox module

- [x] 2.1 Add the tables of the inbox items, the background calls (with the partial index on `state = 'running'`), the call parts, and the signals to the schema setup of the harness. Done when: the schema test makes them in a fresh test schema. `EXPLAIN` of the sweep query on 200,000 terminal rows and 8 live rows shows the index scan (spike `in-memory-promote.test.ts`, the sweep plan).
- [x] 2.2 Add `src/inbox/`: the item type, the kind registry with `renderItems`, the put with `ON CONFLICT DO NOTHING`, the coalesce by key, and the take by priority then arrival. Done when: unit tests cover a duplicate put, a coalesced burst with its count, and the order (spike `thread-inbox.test.ts:234`).
- [x] 2.3 Add the claim and the release with the thread row lock. Add the wake turn id `notify-<itemId>`, the cap for each thread for each hour, and the credential read before a claim. Done when: the race test with 25 rounds of 12 parallel writers passes. A run with 200 rounds passes one time (spike `thread-inbox.test.ts:149,205`, `credential.test.ts`).
- [x] 2.4 Add the signal channel: one listener for each process on a harness channel, and the send with `pg_notify` in the insert statement. Add the cursor read, the read after a reconnect, and the fallback timer. Done when: the tests show a delay under 50 ms from another pool, and three signals recovered after a killed listener connection (spike `signals.test.ts`).

## 3. The turn-start marker and the stored turn

- [x] 3.1 Add the turn-start key with the origin to the harness `providerOptions` namespace, and write it on the first row of each turn. Done when: the storage test shows the key on the first row only.
- [x] 3.2 Change the turn-boundary predicate and its SQL twin to the marker. Keep the fallback for a user row that no marked row precedes in its turn. Done when: the paging test, the token-window test, and the `retractLastTurn` tests pass on three threads. The threads: a new thread with two user rows, a wake turn, and an old thread with no marker.
- [x] 3.3 Store each later user message of a turn as a user row of its round, with its author and display projection. Store each rendered item as a synthetic row with its kind and id. Done when: the round storage test shows the rows. The display read shows the item as a notification.

## 4. Delivery and preempt in the loop

- [x] 4.1 Add the inbox read at each step boundary and after the final text in `run-loop.ts`, as a durable operation keyed by the step. Add the items after the tool results. Done when: the loop test shows the message after the tool result, one more request after a final text, and the same items on a replay (spike `mid-turn.test.ts:151`).
- [x] 4.2 Add the preempt middleware inside the model step: race the first content part against the inbox signal, abort only the request, take the messages, send again, and record one call. Strip the custom part in `recordedMessagesOf`. Done when: the test shows two provider requests, one recorded step, no abort of the tools, and a replay with no request (spike `preempt.test.ts:198,238`).
- [x] 4.3 Make `chatTurns.open` put the message into the inbox and give `queued` for a busy thread. Remove `turn_in_progress`. Done when: the open test gives `queued` with the running turn id, and the running turn takes the message. Update the chat-turn tests that expected `turn_in_progress`.
- [x] 4.4 Write a user `message-start` frame for each later user message, with the id of the item. Carry the origin of the turn on the first frame. Done when: the stream test shows the second `message-start` before its request, and the origin on the first frame.
- [x] 4.5 Fix `applyChatFrame`: a user `message-start` closes the assistant message and opens a new one with the next assistant id. Add the outcome `backgrounded` with the call id to the tool-call part and to `schemas/chat-events.ts`. Done when: the fold test shows two assistant messages around the user message, and the `backgrounded` part carries its id.

## 5. Background calls

- [x] 5.1 Add `inline` and `summarize` to `defineTool`, with the throw for `startsWorkflow` plus `inline`. Mark `execute_command`, `acquire_sandbox`, `release_sandbox`, `report_blocker`, and `update_working_memory` as `inline`. Add a test that each tool with the sandbox exec dep is `inline` or `startsWorkflow`. Done when: the `defineTool` tests pass and the dep test passes.
- [x] 5.2 Add `src/background/`: the call row with the lease and the renewal, and the promote hub that holds a promote until the next boundary. Add the continuation in an `AsyncLocalStorage.snapshot()` taken at module load, and the emit route that stops at the promote. Done when: the tests show five facts. The step records the placeholder. The work runs one time. No ghost frame lands. A part before the promote is kept one time. The second call of a reply is promoted in the same step (spike `in-memory-promote.test.ts:199,220,250`, `data-parts.test.ts`).
- [x] 5.3 Wire the promote into the tool adapter (`settleCall`): on a `user.message` item, each running promotable call gets the placeholder, the row lands before the placeholder, and the call leaves the call lock. Done when: the adapter test shows the placeholder, the row, and the next non-concurrent call running beside the promoted work.
- [x] 5.4 Add the end of a call: the terminal state and the item in one transaction, and the wake after the commit. Add `call.done` with the summary and the reference, `call.failed`, and the usage of the call in the item. Done when: a test reads between the two writes and never sees a terminal row without its item (spike finding "the end of a call is not atomic").
- [x] 5.5 Add the sweep at process start and on the lease timer, with `call.interrupted` without the wake flag. Add the incarnation match that makes a late end write nothing. Done when: the crash test shows one interrupted item, the turn replays its placeholder, and the dead promise writes nothing (spike `in-memory-promote.test.ts:274`).
- [x] 5.6 Add the stop of a call: the abort through the signal channel, the row `canceled`, the `call.canceled` item, and the deadline that cancels with a wake. Add `call` to `WorkKind`, the list of running calls, the "waits for a person" flag of a thread, and the stop path in `app/work.ts`. Done when: the work tests show the call in the list, the stop through the surface, and a turn stop that keeps the call.
- [x] 5.7 Add the call-parts channel: the table write for a part after the promote, and the durable flag for a kept part. Add `ChatTurns.readCall(callId)`, and the display read that puts a kept part after its tool card. Done when: the tests show the live read, the kept part after a reload, and the card state taken from the call row (spike `data-parts.test.ts`).

## 6. Promoted sub-agents

- [x] 6.1 Promote a `startsWorkflow` call: the placeholder, and the child that continues. The child writes `call.done` with its usage at its end. The reader of the turn stops its merge of the child at the promote. Done when: the test shows the planner that ends after its turn, the item with the usage, and a turn read that ends with the turn (spike `job-ownership.test.ts:326`, `data-parts.test.ts` item c).
- [x] 6.2 Change `chatTurns.stop`: cancel the turn without `cancelChildren`, then cancel by id each child that the call table does not list. Done when: the test shows an analogy child `CANCELLED` and a promoted planner that continues (spike `job-ownership.test.ts:273`).
- [x] 6.3 Replace `DBOS.getResult` in `sub-agent.ts` with one `recv` on a topic of the call. Then a result arrives at once, and the promote race is one durable operation. Done when: the sub-agent test shows the result in under 100 ms and a replay that takes the same branch (spike `background-call.test.ts:137,172`).
  - Note: the path of a record run keeps `DBOS.getResult` (`harness/src/loop/sub-agent.ts:291`). `DBOS.patch` takes its function id after an await, and the calls of a reply start their children at the same time. Thus a patch at the call gives an order of function ids that the timing decides. `tmp/claude/SESSION.md` holds the fix.
- [x] 6.4 Move the usage of a promoted child out of the turn rollup and into the ledger rows of each call. The thread total is the sum of the rows. Done when: the usage test shows a stopped child with its completed rows and a thread total with no double count (spike `usage-ledger.test.ts:161`).

## 7. Credentials and the wake

- [x] 7.1 Key the turn credentials by thread, and change `credentialFor` to take `{ threadId, turnId }`. A sub-agent and a background call read the credential of the thread. Update the CLI composition root to the new signature with its fixed credential. Done when: the credential tests show a promoted sub-agent that reads the thread credential after its turn, and a wake turn that uses it (spike `credential.test.ts:106,115,136`).
- [x] 7.2 Start the wake turn from a claim: the origin `notification`, and the opening with the marker, the items, and no user message. Add the context records, and the coalesce window before the first take. Done when: the test shows one turn for 20 items, the opening rows, and the frames with the origin.
- [x] 7.3 Apply the cap and the credential read in the claim. Done when: the tests show `capped` claims that a user turn later takes. A thread with no credential gets no turn, and the work list reports "waits for a person".

## 8. Integration

- [ ] 8.1 Run the three eval case sets of group 1 against the branch, and run `compare` against the baselines. Done when: the new reports replace the old ones in `evals/results/`, and each regression is fixed or recorded with its reason.
- [ ] 8.2 Run `tsc -p tsconfig.build.json`, `bun run format`, and `bun test` one time at the end. Done when: each passes.
- [ ] 8.3 Run the `harness:verify` skill against a scratch consumer: a turn with a slow tool, a message during the call, the placeholder, the wake turn, and the stop of a call. Done when: the scratch consumer shows each step.
- [ ] 8.4 Update `harness/CLAUDE.md` and `harness/CONTEXT.md`: the inbox, the background calls, the turn-start marker, the `queued` result, and the `credentialFor` signature. Done when: the sections name the modules and the rules of this change, and `tmp/claude/SESSION.md` holds no entry that this change fixes.

## Workflow follow-up

- Remove the spike worktree with `wt rm` after the change is archived.
- The next changes, in order:
  - the `resumable` class for `execute_command`
  - the `wait` tool and watchers
  - agent instances with handles
  - the run as a source with subscriptions
  - Cortex: the thread mandate and the thread stream
  - Himmel and the CLI TUI
