# Design

## Context

See `proposal.md` for the motivation. The facts that shape the approach:

- A chat turn is one DBOS workflow (`src/app/chat-turn-workflow.ts`). It claims its thread in `src/state/active-turns.ts`, and the release is a separate step after the close.
- A tool call runs inside one DBOS step, through `durableTools` (`src/loop/tool-adapter.ts:196-197`). Only a tool with `startsWorkflow` runs in the body. A step cannot `recv`, and it cannot start a workflow.
- One abort signal stops the model request and each tool (`src/loop/run-loop.ts:1005`).
- The turn boundary of the stored thread is "a user row that is not synthetic" (`src/memory/thread-history.ts:374`).
- The turn id keys the credential of a turn, and the turn drops it at its end (`src/app/chat-turn-workflow.ts:161-165`).
- The frame fold puts each later part into the one assistant message of the turn (`src/contracts/chat-frame.ts:188-197,280-287`).
- DBOS 5.3 keeps its context in an `AsyncLocalStorage`. A start inside a workflow always makes a child (`dbos.js:1237`). `send`/`recv` and the streams use `LISTEN/NOTIFY`. The queues only poll, at 1 s by default.
- The AI SDK 7.0 steering API (`experimental_createSteering`) does not fit: our `prepareStep` gives the whole message list, which drops the steer, and the steer is in memory.

A spike verified each decision below with 52 tests against the real DBOS and AI SDK. The spike code is in the worktree `spike/background-tools`, under `harness/src/spike/background/`. Its findings file names the test of each decision. The design notes of the discussion are in `design-notes.md` of this change.

## Goals / Non-Goals

**Goals:**

- One send mode for the user. The harness selects the mechanism, and the user selects nothing.
- No tool author declares anything to make a call promotable.
- The path with no promote stays exactly as it is today: the same steps, the same checkpoints.
- Each mechanism is replay-safe. A recovery takes the same branch as the first run.
- The inbox and the background calls are plain Postgres tables that a host can read. DBOS owns the execution, not the model.

**Non-Goals:**

- A call that survives a crash (the `resumable` class). A promoted call that a crash stops becomes `interrupted`.
- The `wait` tool, watchers, agent instances with handles, the run as a source, the thread stream across turns.
- Any host change. Cortex, Himmel, and the CLI TUI come in their own changes.
- A migration of the stored turns. The reader treats an old user row as a turn start.

## Decisions

### D1. The inbox is a table of the harness, not a DBOS topic

The inbox is a table with the columns of the item (see the `thread-inbox` spec), a state, and the turn and step that took it. DBOS `send`/`recv` carries only the wake signal to the turn.

Why: a DBOS topic has no dedupe key, no coalesce key, no priority, and no query for a host. The items are domain data that the UI and later Cortex read. DBOS stays the engine; nothing outside the execution layer reads a DBOS table.

Alternative: a long-lived receiver workflow for each thread that `recv`s each item. Rejected: its log grows with each message, it must exist before the first item, and a recovery replays the whole log.

### D2. The claim and the release lock the thread row

Both operations `SELECT ... FOR UPDATE` the thread row, then read the new items. The release releases only when no new item exists. The claim of a free thread by an item starts the turn `notify-<itemId>`.

Why: the spike's first version used one `UPDATE ... AND NOT EXISTS`. Under `READ COMMITTED`, the subquery reads the snapshot of the statement start. A claim between that start and the row lock can then leave an item on a free thread. The row lock closes the window. 200 rounds of 12 parallel writers lost no item and never ran two turns.

The release moves out of its own step into the transaction of the close.

A claim commits before its workflow starts. In that gap the status of the workflow is unknown. Thus a claim holds the thread for a start grace, and a second claim treats the holder as alive until the grace ends. After the grace, a holder with no workflow status is dead, and the thread is free.

### D3. Delivery at the step boundary through `prepareStep`

The loop reads the inbox before each model request, inside a durable operation keyed by the step, and adds the items after the tool results. After the final text, the loop reads again. A new item gives one more request, and an empty inbox ends the series.

Why: this is the one place where the AI SDK lets us add messages without a change of history. The record makes a replay take the same items. A message that arrives during a crash waits for the next boundary.

### D4. Preempt before the first token, inside the model step

A middleware inside the durable step of the model call races the first content part against an inbox signal. If a message comes first, the middleware aborts only that request, takes the messages in the step, and sends the request again. The step records one call. After the first part, the message waits for the boundary.

Why: a cancel after the first token pays for the tokens and loses a partial `tool_use`. From Claude 4.6 on, a partial reply cannot continue as a prefill. A text step takes seconds, so the wait costs little. The abort of the request must not be the abort of the turn, which stops each tool today.

### D5. A promoted call keeps its step, and the work runs outside the step context

On a promote, the call writes its row, and the step returns the placeholder, which DBOS records as the result of the step. The work continues as a promise. The promise runs inside an `AsyncLocalStorage.snapshot()` taken at module load, so it carries no DBOS context. The emit of the tool goes through the step context only until the promote. The promote stays active until the next step boundary, because a call that waits under the call lock starts after the signal.

Why: this keeps the path with no promote unchanged. The spike showed the failure of a promise that keeps the step context. While the turn runs, it writes ghost frames into the stream of the turn. After the turn ends, it fails on the owner fence. `AsyncLocalStorage.snapshot()` is a public Node API.

Consequence: a tool that needs the identity of its step cannot use this path. The sandbox exec id is `${workflowId}:${stepId}`. Such a tool is the `resumable` class of a later change. In this change, `execute_command` is `inline`.

Alternative: run every call as a detached child workflow. Rejected: it changes the path with no promote. It needs a start outside the DBOS context, which is a private detail of DBOS 5.3. A tool called from `run_script` cannot start a workflow.

### D6. The call row has a lease, and a bounded sweep marks dead calls

The row holds the executor id, the incarnation of the process, and a lease that the work renews at each third of the lease. A partial index on `state = 'running'` serves the sweep. The sweep marks a row of this executor with an earlier incarnation, or a row whose lease expired. A late end of a dead promise matches on the incarnation and writes nothing.

Why: the sweep must not read the history. With 200,000 terminal rows and 8 live rows, the plan was a bitmap index scan with 4 buffers in 0.025 ms. The lease must be much longer than the renewal interval, or a long pause of the garbage collector gives a false `interrupted`.

### D7. The end of a call and its item are one transaction

The terminal state of the row and the inbox item land in one transaction. The wake signal goes after the commit.

Why: the spike's full run caught the gap. A crash between the two statements leaves a terminal row with no item, and the sweep cannot find it, because the row is not `running`.

### D8. A wake turn derives its id from the item, and a claim reads the credential first

The turn `notify-<itemId>` takes the origin of its opener: `notification` for a call item, with no user message, and `user` for a `user.message` item that a stop left behind. Before the claim starts it, the claim calls `credentialFor({ threadId })`. With no credential, the claim starts nothing, and the item stays `new`.

Why: the id makes a duplicate claim a no-op. The credential read before the wake prevents a paused workflow and a wasted model call. The hook gets the thread id, because a wake turn and a background call have no live turn to key on. Cortex gives a thread mandate in a later change; the CLI gives its fixed credential.

### D9. The turn-start marker replaces the genuine-user predicate

The first row of a turn carries a turn-start key in the harness `providerOptions` namespace, with the origin. The boundary readers (paging, the token window, the retract) read the marker. A user row with no marker reads as a turn start only in a thread stored before the marker existed. The rule: no marked row precedes it in its turn.

Why: a mid-turn user row would split the turn, and a wake turn would merge into the previous turn, so a retract would delete both.

### D10. Stop ends the turn only

`chatTurns.stop` cancels the turn without `cancelChildren`, then cancels by id each child that the background-call table does not list as promoted. A background call has its own stop. A stop of an in-memory call aborts its signal through the cross-process signal channel.

Why: the user decided that Stop keeps background work, as Claude Code does. A cancel with `cancelChildren` would reach a promoted sub-agent.

### D11. Signals across processes through a `LISTEN/NOTIFY` channel of the harness

One channel and one listener for each process, modeled on how DBOS uses its own channels. The send inserts the row and calls `pg_notify` in one statement. The listener reads the rows after a cursor, reads again after a reconnect, and runs a fallback read on a timer. Measured: p50 1 ms, p95 2 ms, a lost signal recovered 9 ms after the reconnect.

Why: the preempt and the stop of an in-memory call target a process, and Cortex runs more than one. The DBOS client is private, so the harness cannot share its channel.

### D12. The kind registry renders items

Each kind has one entry: the model text, the display descriptor, the dedupe rule, the coalesce key, the priority, and the wake flag. The turn calls `renderItems` and never branches on a kind. The texts of the placeholder and of the items are drafted in the spike findings (phase 4, section e), with a short call id and the "system notification" envelope.

Why: later changes add kinds for runs, watchers, timers, and agent messages without a change of the turn code.

### D13. The parts of a promoted call go to a channel of the call

A promoted in-memory call writes its parts to a table keyed by the call id and a sequence. A kept part is marked durable. The display read puts it after the tool card of the call. `ChatTurns.readCall(callId)` reads the channel live. A promoted sub-agent keeps its own DBOS stream, and the reader of the turn stops its merge at the promote.

Why: a part after the promote cannot enter the stream of the turn (D5), and a part that the display keeps must survive a reload. The thread-level stream that merges turns and calls comes with the Cortex change.

### D14. Usage goes to the ledger of each call

A promoted child reports its usage in its item. The rollup of the turn does not hold it. The thread total is the sum of the ledger rows.

Why: a rollup of a turn cannot include calls that end after the turn, and a canceled child has no result to carry its usage.

## Risks / Trade-offs

- [A deploy interrupts each promoted in-memory call.] → At shutdown, the process waits for its calls up to a drain period that the host gives. The sweep marks the rest `interrupted`. The `resumable` class of a later change covers the calls that must survive.
- [A false `interrupted` from a lease that expires while the process lives.] → The lease is at least 10 times the renewal interval.
- [The model ignores the placeholder and polls or guesses.] → The placeholder text says what to do. Eval cases measure it before the implementation lands (see `tasks.md`).
- [The vendor bills a request that the preempt cancels.] → The cancel happens only before the first token, which is the cheapest moment. The cost is accepted.
- [A promoted call that needs its step identity misbehaves.] → `execute_command` and the lease tools are `inline` in this change. A unit test makes sure that each tool with the sandbox exec dep is `inline` or `startsWorkflow`.
- [The stored tool card of a promoted call says `ok` at reload.] → The card stores the outcome `backgrounded`. The display takes the state from the call row.
- [Two user turns of one thread interleave on different processes.] → The row lock of D2 is the only claim path. The run with 200 rounds covers it.
- [The private detail of DBOS: a start inside a workflow makes a child.] → This change makes no detached start. Promoted sub-agents stay children, and D10 spares them.

## Migration Plan

1. Add the tables of the inbox, the background calls, the call parts, and the signals with the schema setup of the harness. No row of `messages` changes.
2. Ship the reader change of D9 first. It reads old threads as today.
3. Ship the turn changes. An embedder that still expects `turn_in_progress` gets `queued`. The CLI takes the new result in the same release.
4. Rollback: the tables stay, and the old open refuses a busy thread. A marked user row reads as a turn start under the old reader too. A marked synthetic row does not, thus a wake turn merges into the previous turn under the old reader. This is accepted for a rollback.

## Defaults

- The drain period at shutdown is 20 s. A host can set it, and it must fit the grace period of its process manager. Kubernetes gives 30 s by default.
- The cap is 20 wake turns for each thread for each hour. A host can set it.
- The lease of a background call is 60 s, renewed each 20 s.
- The coalesce window before the first take of a wake turn is 300 ms.
- The start grace of a claim is 10 s.
- The display shows at most 200 kept parts of each background call.
