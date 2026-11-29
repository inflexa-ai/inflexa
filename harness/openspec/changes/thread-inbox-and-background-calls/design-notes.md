# Background calls, steering, and the thread inbox: design

Terms: a **background call** is a tool call that continues after its turn stopped waiting for it. The word *job* is reserved for submitted compute, for example a Slurm job. The spike code still says `job`.

Status: a design for discussion. It is not a spec. A spike verified the mechanics. The spike code is in the worktree `spike/background-tools`, in `harness/src/spike/background/`. Its 32 tests pass. The spike changed no production file.

Sources:

- `tmp/claude/research-background-tools.md`: how other harnesses do this, with source links.
- `tmp/claude/audit-async-sync.md`: the asynchronous work and the synchronous work of the harness today.
- `tmp/claude/mandates-for-wake-turns.md`: Nexus mandates and the credentials of a turn.
- `tmp/claude/arch-review-backend.md` and `tmp/claude/arch-review-frontend.md`: what the design breaks.
- `<worktree>/tmp/claude/spike-background-tools.md`: the spike results, phase 1 and phase 2.

## 1. The goal

The chat must feel fluid. The user sends a message at any time, with one send button. The user does not select a mode. The harness selects the mechanism:

| State when the message arrives | What the harness does |
| --- | --- |
| No turn runs | The message opens a turn. |
| The model request has no token yet | The harness cancels only the model request. Then it sends the request again with the message. |
| The model streams after the first token | The message waits for the step boundary. A text step takes some seconds. The same turn then answers the message. |
| Tool calls or sub-agents run | Each call that can move goes to the background as a background call. The call gets a placeholder result. The message enters the turn at once. |

The Stop button stays a separate control. Stop ends the current turn only. Background calls continue. The UI gives a separate control to stop a background call.

A background call sends a notification when it ends. The notification goes into the inbox of the thread. If a turn runs, the turn takes the notification at the next step. If no turn runs, the notification starts a turn. The user sees that turn stream live.

The Claude Science export shows this behavior. A user message moved a running `bash` call to the background. The call got a permanent placeholder. A `wait_for_notification` tool or a new turn gave the result later.

## 2. How other harnesses do it

- **Placeholder plus a later notification.** Claude Code, opencode, Cline, and Claude Science use this pattern. The transcript stays append-only, thus the prompt cache stays valid.
- **The real result written back into the call.** Mastra uses this pattern. It breaks the prompt cache from that call on. We do not use it.
- **Polling by the model.** Codex and Gemini CLI use this pattern. We do not use it.
- **Steer and queue.** pi, AI SDK 7, Claude Code, Cursor, Devin, and Amp have two modes for a message mid-turn. Devin and Amp use steer as the default. Our users are casual users, thus we use one mode: steer.
- **The Anthropic API.** Each `tool_use` must have a `tool_result` in the next message. A partial `tool_use` cannot be recovered. From Claude 4.6 on, a partial answer cannot continue as a prefill. Thus a cancel after the first token loses work and costs money. We cancel only before the first token.

The research lists the pitfalls. The design answers each one:

| Pitfall | Answer in this design |
| --- | --- |
| A `tool_use` with no result gives an API error | The placeholder closes the call at once. |
| The model guesses a result or polls in a loop | The placeholder says "do not poll and do not guess". The `wait` tool is the only way to block. |
| Duplicate wake-ups | Each inbox item has a unique id. A turn id comes from the id of the item. |
| A notification is lost in a crash | The inbox is a table. The claim and the release lock the thread row. |
| A user message races a call end | One ordered inbox holds both. |
| A storm of notifications | A coalesce key and a cap on wake turns. |
| A cancel that the background call does not obey | The UI shows "stop requested" until the background call has a final status. |
| A large output fills the context | The item holds a reference to the output, not the output. |

## 3. The design

### 3.1 The thread inbox

One table for each thread holds the user messages and the notifications. The fields of an item:

- `id`: unique. A duplicate item makes no row. Example: `done:<callId>`.
- `kind`: for example `user.message`, `call.done`, `run.ended`, `run.step-failed`, `timer`, `agent.message`.
- `source` and `origin`: who wrote the item.
- `wake`: true if the item starts a turn on a free thread.
- `priority`, and `coalesceKey` for a burst that is one fact.
- `payload`: small. `payloadRef`: a reference to a large output.
- the state: `new`, `taken` with the turn and the step, `withdrawn`.

A turn takes all new items at each step boundary, in `prepareStep`. The thread is released only when the inbox has no new item. The claim and the release first lock the thread row with `SELECT ... FOR UPDATE`. Then they read the inbox.

The spike ran 200 rounds of 12 parallel writers against a turn. No item was lost, and no two turns ran on one thread.

A new item on a free thread claims the thread. The claim starts the turn `notify-<itemId>`, thus a duplicate claim starts no second turn.

The turn does not branch on the kind. A registry renders each kind to model text. The spike added a kind while the test ran, and the turn code did not change. A new kind later needs only a registry entry: connectors, MCP calls, other compute, other kinds of analysis, and agent-to-agent messages.

The user does not see the inbox. The user sees its effects: the background set, the origin of each turn, and the state of a message.

### 3.2 Background calls

A background call is a tool call or a sub-agent that moved to the background.

- **The start.** The turn starts the background call as a top-level workflow, with no parent. Thus no cancel of a turn can reach the background call. A background-call table of the thread holds each background call for the list and for the stop. The spike measured three ways to start a background call, with 50 starts each:

  | Way to start | Start delay p50 / p95 | Cost when idle |
  | --- | --- | --- |
  | `DBOSClient.enqueue`, queue poll at 1000 ms (the default) | 994 / 1046 ms | 1 transaction/s for each process |
  | `DBOSClient.enqueue`, queue poll at 100 ms | 99 / 104 ms | 9.8 transactions/s for each process |
  | `DBOS.startWorkflow` outside the workflow context | 0 / 1 ms | none |

  DBOS 5.3 has no public option to start a top-level workflow from inside a workflow. A start inside a workflow always makes a child (`dbos.js:1237`). But DBOS keeps its context in an `AsyncLocalStorage`. A start inside an `AsyncLocalStorage.snapshot()` that the module takes at load time makes a top-level workflow. The spike verified the result: no parent, no second background call on a replay, and a turn cancel with `cancelChildren` does not reach the background call.

  **Recommendation:** one `startDetached` helper that uses the start outside the context, with a guard test that fails if a DBOS upgrade changes the behavior. The background call gets the root turn and the OpenTelemetry context in its input. We also ask DBOS for a public option. If the guard test fails, the helper changes to the queue at 100 ms. A child call with a changed Stop is not safe, because other call sites cancel with `cancelChildren` (`chat-turn-workflow.ts:231`, `sub-agent.ts:215`, `run-canceler.ts:175,182`, `purge-analysis.ts:309`). A child also gets the deadline of its parent (`dbos.js:1272`).
- **The promote race.** The call starts the background call. Then it makes exactly one `DBOS.recv` on the topic `bg:<toolCallId>`. The background call sends `done` with the result. The host sends `promote`. The first message wins. `recv` takes and records the message in one transaction, thus a replay takes the same branch. A `Promise.race` of `getResult` and `recv` is not durable, and the spike showed it.
- **The placeholder.** It never changes. It gives the background-call id. It tells the model that a notification comes when the call ends, and that the model must not poll or guess.
- **The end.** The background call writes a `call.done` item with a short summary, the usage, and a reference to the full output.
- **The stop of a background call.** `cancelWorkflow(callId)`, then a `call.cancelled` item.

Which tools can move: today only tools with `startsWorkflow` run in the workflow body (`harness/src/loop/tool-adapter.ts:196-197`). Each other tool call runs in one DBOS step, and a step cannot `recv`. A `backgroundable(tool)` wrapper solves this. It runs the call in the body, and the background call runs the `execute` of the tool in one step. The spike verified the wrapper and its replay. A tool declares `background: { summary, cancel }` in `defineTool`.

The first tools to move:

- `generate_plan`: up to 300 iterations, with a cap of 30 minutes.
- the literature and research sub-agents, and `run_script`: a cap of 180 s.
- `download_ref`: up to 20 URLs, one after the other, with no total cap.
- long MCP calls.

### 3.2a Two durability classes

Each tool call can be promoted. Only some calls must survive a crash. Thus a tool is in one of two classes:

| Class | Which tools | How it runs | After a crash |
| --- | --- | --- | --- |
| Durable call | Tools that declare `background`: downloads, sub-agents, `run_script`, MCP calls, sandbox work | A detached workflow from the start (3.2) | DBOS recovers the background call. |
| In-memory promote | All other tools | A step of the turn, as today | A sweep writes `call.interrupted`. The agent can call the tool again. |

The in-memory promote works as follows. The spike verified each item:

- The call races its work against a promote of the turn inside its step. On a promote, the call writes a call row. Then the step records the placeholder. The work continues as a promise, and its end writes one `call.done` item.
- A promote stays active until the next step boundary. A call that waits under the call lock and starts after the promote also goes to the background at once.
- The continuing promise must not keep the DBOS context of its ended step. Without a fix, it writes ghost frames into the stream of the turn. The fix: the work runs from the start in an `AsyncLocalStorage` snapshot that the module takes at load time. The emit of the tool goes through the step context only until the promote. Thus a tool that needs the identity of its step must be a durable call. Example: the sandbox exec id is `${workflowId}:${stepId}`.
- The call row holds the executor id, the incarnation of the process, and a lease that the work renews. The sweep reads only rows with `state = 'running'`, through a partial index. With 200,000 finished rows and 8 live rows, the sweep took 0.025 ms. The cost grows with the live background calls, not with the history.
- The sweep marks a row as interrupted in two cases: the row is of this executor and of an earlier incarnation, or its lease expired. The late end of a dead promise writes nothing.
- An interrupted item does not wake an idle thread. A user stop gives `cancelled` and does not wake. A deadline gives `cancelled` and wakes.

The texts that the model reads (drafts from the spike):

- The placeholder of a durable call: "`<tool>` continues as the background call `<id>`. It survives a restart. Its result comes later as a message "[call `<id>` done]". Do not call `<tool>` again for the same input, do not poll, and do not guess the result. Call wait to block on it, or stop_call to stop it."
- The placeholder of an in-memory call: the same text, without the restart sentence, plus: "If the server restarts first, the message is "[call `<id>` interrupted]" and the work has no result."
- Done: "[call `<id>` done] `<tool>` finished. Result: `<value>`".
- Cancelled: "[call `<id>` cancelled] The user stopped `<tool>`. It has no result."
- Interrupted: "[call `<id>` interrupted] `<tool>` stopped because the server restarted. It has no result. Call it again if you still need it."

Changes to the drafts:

- Each notification also gets the envelope "This is a system notification, not a message of the user".
- The text uses a short background-call id, for example `j-7f3a`, because the full id has about 40 characters.
- The thread store marks each notification as synthetic, so that the display does not show it as a message of the user.

### 3.2b Data parts of a background call

A tool emits data parts, for example `data-tool-progress` and `data-run-card`. A part is transient, or the round keeps it (`harness/src/loop/chat-stream.ts:163-172`). After a promote, the parts cannot go into the turn stream. The spike verified this design:

- A durable call writes its frames to the DBOS stream of its own workflow.
- An in-memory call has no workflow. It writes to a table of call parts, with the key background-call id plus sequence.
- Each source of frames gets a row in a thread index: each turn, each durable call, and each in-memory call. The thread reader follows each source.
- The reader must wait for a source whose index row comes before its workflow exists. `childChunks` does the same today.
- A late reader needs an order key for each thread, because an order by arrival is correct only for a live reader.
- A kept part of a background call goes into the call parts with `durable = true`. The display projection puts it after the tool card of the call, by call id and background-call id.
- The stored tool card of a promoted call has the outcome `ok`. Thus the display takes the state of the card from the background call.
- The emit decides at call time. The call waits for the emits of the step before it returns the placeholder. A part before the promote appears one time, in the tool card. A part after the promote goes only to the background call. No ghost frame occurs.
- A replay of the turn and a recovery of a durable call write each part one time.
- A promoted sub-agent: today `read(turnId)` holds its `finish` until each child ends (`chat-stream.ts:354`). The spike measured `finish` 1.5 s late. A sub-agent in the thread index lets the turn read end, and the thread reader still shows the frames of the planner.

### 3.3 Steering

- **Before the first token.** A middleware inside the model step races the first token against a user message. If the message comes first, the middleware aborts only that request. Then it takes the messages and sends the request again. The step records one model call, and a replay is the same. The tools and the turn get no abort.
- **After the first token.** The message waits for the step boundary. The same turn answers it.
- **At the end of a series.** The turn takes the inbox again. A new item gives one more series. An empty inbox releases the thread.

The AI SDK steering API (`experimental_createSteering`, `ai` 7.0.154) does not work for us. Our `prepareStep` gives the full message list, thus the SDK drops the steer. The steer also lives in memory, thus a recovery loses it. The DBOS topic and the inbox drain work, and they survive a replay.

### 3.4 Steering a sub-agent

The planner is the primary example. A user message promotes the planner to a background call, and the chat agent reads the message. The chat agent then selects one of these:

- It sends a steer to the inbox of the planner. The planner takes it at its next step.
- It stops the planner and starts it again with the new facts.
- It does nothing, because the planner already has the facts.

The spike verified the forwarded steer and the stop.

### 3.5 Waiting

The `wait(ids?, timeoutSeconds)` tool ends in one of three ways:

- a listed call ends
- the timeout
- a user message, at once

The agent uses `wait` only when the next step needs the result in the same turn. In each other case, the agent ends its turn, and the notification wakes it. The `wait` tool replaces the wait mode of `inspect_run` (`harness/src/tools/research/inspect-run.ts:149-266`). The tool must not run beside another call of the same reply.

The model can also ask for the background at the start, because it can do other work in the meantime. Example: it starts a download, then it writes the analysis script. This is a later step. Promote on a user message comes first.

### 3.6 Watchers and timers

A watcher is a filter on events that the harness or the host emits, with a deadline. It writes an inbox item only when a state changes. The watchers are data, not code that the agent writes. Candidates:

- A run step fails, or a QC gate fails. The agent can stop a run early.
- A run gets to a named step, for example the end of the alignment.
- A file arrives in the workspace or in the store. Today the queued `store add` transfers tell nobody that they ended.
- Another person answers an ask or starts a run in the same analysis.
- A timer: "look again in 2 hours".

A watcher on an external source, for example a GEO accession, needs polling outside the harness. It is not in the first version.

Later, agent-to-agent messages use the same inbox. A watcher can then be a subscription of one agent to the events of a different agent.

### 3.7 When a notification wakes the agent

- Work that the agent started in this thread: wake. This includes promoted tools, sub-agents, and runs. The user gets "your analysis ended, here is the result".
- Failures: always wake.
- Watchers: wake only on what the agent subscribed to.
- A burst of items that arrive close together gives one wake turn. The spike gave one turn for 20 items.
- A cap of wake turns for each thread for each hour. Items over the cap stay new until the next user turn.

Runs belong to the analysis, not to a thread. Thus delivery is a subscription. The thread that starts a run subscribes to it automatically. Another thread subscribes through a watcher. If no thread subscribes, the event goes only to the UI.

### 3.8 Credentials and mandates

The facts:

- Before each model call, the harness makes sure that the turn has a credential (`credentialGuard`, `harness/src/loop/turn-credentials.ts:83`). In Cortex, the model call needs billing headers. Cortex gets them from Nexus `resolve-attribution` with the credential of the user (`cortex/managed/billing/resolver.ts:126-133`).
- The billing ID belongs to the analysis. The credential lets Cortex ask Nexus for that ID. Nexus first makes sure that the user has access to the analysis. Thus a message of a collaborator causes no billing race.
- Nexus accepts a mandate on each call that a chat turn makes. Runs already use mandates for their model calls.
- Only the passport of the user can issue or renew a mandate. The window is 48 h. A revoke is final.

The design:

- Cortex issues a thread mandate at the first user turn: an analysis mandate with `[read, write, execute]` and `purpose: "thread:<id>"`. Nexus needs no change.
- Cortex renews the mandate at each user turn, and it gives the mandate through `credentialFor`.
- The harness keys the credential by thread, not by turn. The hook gets `{threadId, workId, workKind}`. Today a promoted background call always pauses with the cause `credential`, because the turn drops its credential when it ends (`harness/src/app/chat-turn-workflow.ts:161-165`).
- A wake turn and a background call use the thread mandate for their model calls.
- If the mandate is absent or expired, only the work that needs it waits. The spike showed a background call that waits in `PENDING` and continues after a renewal.
- An action that needs the user waits as a background call until the user is present. Example: `execute_analysis`. Today this tool adopts the mandate that it gets and revokes it when the run ends (`cortex/managed/auth/nexus-run-authorizer.ts:203-211`). Thus in a wake turn it would revoke the thread mandate.
- A watcher that fires after 48 h with no user turn finds an expired mandate. That wake waits on `credential` until the user comes back.

The CLI has one fixed credential, thus this part changes nothing in the CLI.

### 3.9 Asks and pauses: recommendation

An ask belongs to a tool: an approval or a question inside a call. Today the ask blocks the turn in `recv` for up to 30 minutes (`harness/src/tools/approval/workflow-approval.ts:18,78`).

**Recommendation: an ask becomes a waiting background call.**

- The call that asks gets a placeholder: "waits for the answer of the user".
- The turn can end. The ask card stays in the UI.
- The answer goes into the inbox. The call then continues as a background call, and its end is a notification.
- A free message during an ask is a normal message. It does not answer the ask. The agent reads it and can withdraw the ask or ask again.

The reason: an automatic reject surprises a casual user. A message such as "also use the second sample" must not cancel an approval.

Today, plan approval appends a record, but it does not read the claim of the thread first (`harness/src/app/approve-plan.ts:111-120`). Long turns and wake turns make that race common. Thus plan approval becomes an inbox item.

**Pauses stay as they are.** A pause for an outage or a host stays a pause of the turn, because the turn cannot do work. Two changes:

- A user message to a turn that waits on `credential` also resumes the turn. The user is present, thus Cortex renews the mandate.
- The inbox continues to fill during a pause. The turn takes the items when it resumes.

### 3.10 One stream for each thread

DBOS writes a stream only from its own workflow. Thus the thread stream is an index of turns plus the stream of each turn. The index row holds the turn id and its origin: user, notification, or timer. A reader of the thread reads each turn stream in order. The spike showed a reader that starts before a wake and sees the wake turn live.

The thread stream carries:

- `turn-started` with its origin
- the frames of each turn
- `turn-ended`
- the delivery state of each message
- each change to the background set

Production needs these parts:

- `LISTEN/NOTIFY` in place of the poll.
- An offset (the turn sequence plus the frame offset) and SSE ids, so that a client continues after a reconnect. Today each reattach replays the full turn.

## 4. What the design breaks, and the fix for each

### 4.1 Harness

| What breaks | Where | Fix |
| --- | --- | --- |
| A turn is "a user row that is not synthetic". A mid-turn message splits the turn. A wake turn merges into the previous turn, and a retract deletes both. | `memory/thread-history.ts:374` | Store an explicit turn-start marker with its origin. |
| A second message gets `turn_in_progress`. | `app/chat-turn-workflow.ts:193` | `ChatTurns.send` writes to the inbox. |
| The release is a separate step after the close. | `app/chat-turn-workflow.ts:374`, `state/active-turns.ts:92` | One transaction that locks the thread row, then reads the inbox. |
| Stop uses `cancelChildren` and kills child calls. | `app/chat-turn-workflow.ts:229-231` | Start background calls detached (3.2). |
| `read(turnId)` waits for each child stream. A promoted child keeps the stream open. | `loop/chat-stream.ts:328-363` | A detached background call writes no frames in the stream of the turn. |
| The credential is keyed by turn. | `app/chat-turn-workflow.ts:161-165`, `loop/sub-agent.ts:131` | Key the credential by thread (3.8). |
| No "call" kind of work. The stop of a paused background call does nothing. | `app/work.ts:200,277` | Add one `call` kind to `WorkKind` and `PauseWaiter`, not one kind for each source. |
| One abort signal stops the model and each tool. | `loop/run-loop.ts:1005` | A preempt abort for the model request only (3.3). |
| The loop ends after a final text answer. | `loop/run-loop.ts:1150` | Take the inbox at the end of the series. |
| The usage of the turn misses background calls that end after the turn. | `loop/sub-agent.ts:222` | Use the ledger for each call. The ledger is already complete. |
| `foldCallRecord` never sees the record of a promoted call. | tool adapter | The consumer of the notification folds the record of the background call. |
| A promoted call leaves the call lock. A later non-concurrent call runs beside the background call. | `loop/tool-adapter.ts:153,306` | A tool that needs exclusive state across a background call holds its own lock. |
| `download_ref` keeps state in process memory. | `tools/sandbox/download-ref.ts:619` | Move the state into the background call. |
| A sub-agent result arrives up to 1 s late. | `loop/sub-agent.ts:211` | Use one `recv` in place of `getResult`. |
| A script in `run_script` cannot start a workflow. | `loop/run-loop.ts:518` | A script does not start background calls. The tool `run_script` itself can move. |
| The test kit and the evals have no DBOS. | `src/testing.ts` | Give an inbox as an option of the kit. |

Unchanged:

- the append-only storage
- the prefix of the prompt cache
- the provenance kernel, because its activities have no turn key

### 4.2 Cortex

- A second message gets 409 (`managed/http/chat.ts:201-208`). The POST becomes a send to the inbox, and it returns 202.
- The open of a turn needs a passport (`managed/auth/session.ts:27-40`). A wake turn opens with the thread mandate.
- The provenance binding is for each request (`managed/http/chat.ts:171-174`). Thus a wake turn or a background call records no file writes. The binding must come from the thread.
- `GET turn/stream` becomes the thread stream.
- Cortex stores the mandate id of each thread.

### 4.3 Himmel and the CLI TUI

These problems occur in both clients:

- **The shared frame fold.** It puts the answer above a mid-turn message (`harness/src/contracts/chat-frame.ts:188-197,280-287`). Fix: a user `message-start` closes the assistant message and opens a new one.
- **No background state for a tool.** Tool outcomes are `ok | error | denied` (`harness/src/schemas/chat-events.ts:33`). Fix: add `backgrounded` with a `callId`. The notification then completes the tool card.

Himmel:

- Send becomes Stop while a turn runs (`packages/ui/src/components/ai/prompt-bar.tsx:539`). Fix: send and Stop become two controls.
- `LiveTurn` models one user message (`apps/lumen/src/data/threads.ts:167-176`). The merge goes by order. Fix: the client makes the message id and sends it. The merge goes by id.
- The UI finds a turn only through a poll of the work list every 15 s (`apps/lumen/src/data/work.ts:42`). Fix: one thread stream loop in the place of `FollowTurn`.
- The composer blocks a send during the turn of another person (`apps/lumen/.../composer-state.ts:72-78`). With the inbox, this block goes away.

CLI TUI:

- The TUI drops the frames of a turn that it did not open (`cli/src/tui/conversation.ts:465`).
- It ignores `message-start` (`cli/src/tui/chat_tail.ts:21`).
- A submit during a turn does nothing (`cli/src/tui/app.tsx:452`).
- The local server sends no events, thus the TUI polls.

### 4.4 Specs to change

- `chat-turn`: one turn for each thread, the opening message, how a round is stored, and stop.
- `conversation-run-awareness`: "Run completion remains pull-only". This requirement records the old state.
- `sub-agent-workflows`: promote, steer, and the result through `recv`.
- `work-pause`: the `call` kind, a message that resumes a `credential` pause, and the inbox during a pause.

## 5. The UI

- **The composer.** One send button that always sends. Stop is a separate control.
- **A mid-turn message.** It shows at the end of the list at once. When the server reports where the turn took it, it moves to that position. Its states: sending, queued, taken, not delivered.
- **A promoted tool card.** It shows "runs in the background" with a stop control. The notification later completes the card.
- **The background panel.** It sits in the dock above the composer, where the pause dock and the ask dock are now. It lists the background calls, the sub-agents, the watchers, and the timers. It also shows what the agent waits on. Each item comes from the server as a descriptor: the id, the kind, the state, the title, the deadline, the call that started it, and the permitted actions. A new kind thus needs no client change. Rich chat cards keep their own renderers. An unknown part gets a fallback renderer.
- **The origin of a turn.** A wake turn shows its reason, for example "woke: the run ended".
- **The session tab.** A third mark for background work, next to the marks of `sessionMarksOf`.
- **More than one client.** Each tab reads the same thread stream. A collaborator can send during the turn of another person.

## 6. The bespoke code that goes away

- the wait mode of `inspect_run`, and the spec requirement that exists only to stop polling
- the context record of run activity (`harness/src/app/run-activity.ts`), which a background record replaces
- the prompt line "read results on a later turn" (`harness/src/prompts/conversation.ts:52`)
- in the CLI, the completion toast from a snapshot diff, and the `/attention` endpoint and its `run_seen_*` tables, which nothing calls

## 7. Two tracks

The contract between the two tracks comes first. It holds the item shape of the inbox, the background call record, and the turn-start marker.

**Track A: the turn and the tools.**

1. The turn-start marker, more than one user message in a turn, and the fix of the frame fold.
2. The preempt middleware and the drain at the step boundary.
3. The `backgroundable` wrapper, detached background calls, the placeholder, and the stop of a background call.
4. The planner and the research sub-agents as background calls, and the forwarded steer.

**Track B: the inbox and the wake.**

1. The inbox table, the claim and the release, coalescing, and the cap.
2. Wake turns, the kind registry, the `wait` tool, and watchers.
3. The thread credential: `credentialFor` by thread, and the thread mandate in Cortex.
4. The thread stream with offsets. Then the Cortex routes, then Himmel and the TUI.

## 8. Not yet tested

- The preempt signal and the stop of an in-memory call across processes. The spike used memory, and production needs `LISTEN/NOTIFY`.
- The thread stream with `LISTEN/NOTIFY`, offsets, and a reconnect.
- The prompt quality: does the model obey the placeholder, use `wait` correctly, and answer a mid-turn message well? This needs eval cases.
- Whether the vendor bills a request that the preempt cancels before its first token. AI SDK says that it can be billed.
- The full Cortex path with a real thread mandate.

## 9. Decisions settled in the discussion

- Stop ends the current turn only. Background calls continue. A separate control stops a background call.
- Billing belongs to the analysis. A mandate only lets Cortex get the billing ID. Nexus first makes sure that the user has access.
- One send mode, steer, for casual users.
- The user does not see the inbox.
- No spec text until the design is agreed.

## 10. The last spike results

Phase 6 verified the last items. The full spike suite has 52 tests, and each test passes.

- **An ask inside a background call.** A durable call uses the real `workflowApproval`, with the background-call id as the workflow id. The ask reaches the thread as a `call.ask` item that does not wake, plus a `data-ask` frame in the call stream. The real `sendAskAnswer` reaches the background call with no turn. The background call continues, and its end starts a wake turn. A free user message starts a normal turn, and the ask stays pending. An in-memory call uses the same ledger, and one answer function serves both classes.
- **Signals across processes.** The spike used its own `LISTEN/NOTIFY` channel, with the same rules as DBOS. The send writes the row and the notify in one statement. The listener reads the rows after a cursor, reads again after a reconnect, and runs a fallback read on a timer. The delay was p50 1 ms and p95 2 ms. A background call stop took 10 ms. Signals that a killed listener lost came back 9 ms after the reconnect.
- **Usage.** Each model call has one ledger row, and a turn or a background call owns it. The thread total is the sum of the rows, with no double count. A stopped background call keeps the rows of its completed calls. The turn rollup does not hold the usage of a background call that ends after the turn. Thus the ledger gives the thread total.
- **A finding: the end of a background call must be atomic.** The end of an in-memory call wrote the call state and the inbox item in two statements. A crash between the two gives a finished background call with no notification, and the sweep cannot find it. The call state and the item must go in one transaction. The wake comes after the commit.

## 11. The proposals

The user accepts one loss: a promoted tool that a crash stops needs a new call. A crash of the orchestrator is rare, and the tool failed in that case anyway. The two proposals below differ on this point only.

### Proposal A: the hybrid

Section 3.2a gives the hybrid. Tools that declare `background` run as durable calls from the start, and each other tool uses the in-memory promote.

Advantages:

- A long download, `run_script`, or MCP call continues after a crash or a deploy.

Disadvantages:

- `startDetached` relies on a private detail of DBOS. A guard test catches a change, but an upgrade can make the fallback queue necessary, at 100 ms for each start.
- It has two classes of background call, a call workflow, a DBOS stream for each background call, and the `backgroundable` wrapper.
- A detached background call has no parent link. Purge, cancel, and deadlines must find background calls through the background-call table.

### Proposal B: the in-memory promote only (recommended)

Each step-bound tool uses the in-memory promote of section 3.2a. Only work that already has its own workflow stays durable:

- **Sub-agents, for example the planner.** A sub-agent is already a child workflow (`harness/src/loop/sub-agent.ts:195-220`). A promote gives the placeholder, the child continues, and the child writes its own `call.done` item. Thus a promoted sub-agent survives a crash with no new mechanism. The turn stop must not cancel a promoted child. The stop cancels without `cancelChildren`, and then it cancels the sub-agents that are not promoted, by id. The background-call table tells which children are promoted. Today no turn workflow sets a timeout, thus a child gets no deadline from its turn.
- **Analysis runs.** They are already detached workflows. Their end becomes an inbox item.

Advantages:

- No `startDetached` and no private detail of DBOS for tool starts. A promoted tool uses only the public `AsyncLocalStorage.snapshot()` of Node.
- One class of background call for tools. No call workflows for tools and no `backgroundable` wrapper. The path with no promote stays exactly as it is today.
- The long work that matters most survives a crash: sub-agents and runs.

Disadvantages:

- **A deploy interrupts each promoted tool.** A rolling deploy of Cortex restarts its processes, and deploys occur more often than crashes. Fix: at shutdown, the process waits for its in-memory calls, up to the grace period of the pod. After that, the sweep writes `call.interrupted`.
- **A sandbox command can continue after its process stopped.** A promoted `run_script` can leave a command that runs in the sandbox. The sweep must also stop the sandbox command of an interrupted background call, or the lease must expire.
- **A tool that needs its step identity** must take that identity before the promote. Example: the sandbox exec id is `${workflowId}:${stepId}`.
- **An ask of an in-memory call dies with its process.** The sweep must also abort the open ask of the background call.
- **A lease that expires while its process is alive** gives a false `interrupted`, for example after a long pause of the garbage collector. The lease must be much longer than the renewal interval.

A tool can move to proposal A later. Both classes end with the same inbox item, thus the inbox, the UI, and the model text do not change.

### Common to both proposals

- the inbox of the thread, the claim and the release with a row lock, coalescing, and the cap
- wake turns, the kind registry, the `wait` tool, and watchers
- the preempt middleware, and the drain at the step boundary
- `LISTEN/NOTIFY` for the preempt and for the stop of a background call
- the table of call parts, the thread index, and the display that takes the state of a card from the background call
- the turn-start marker, the fix of the frame fold, and the `backgrounded` outcome of a tool
- asks as waiting background calls, and plan approval as an inbox item
- the thread credential and the thread mandate
- the ledger of usage for each call
- the call end and its inbox item in one transaction

### Still not tested

- The behavior of the model: the placeholder, `wait`, and a mid-turn message. This needs eval cases.
- The full Cortex path with a real thread mandate.
- The graceful shutdown of proposal B.

## 12. Decisions of 2026-11-28 and 2026-11-29

### 12.1 Names and classes

A tool has one execution class. The composition root selects the class from the deps that the tool takes. The author sets no flag.

| Class | Tools today | Guarantee |
| --- | --- | --- |
| `step` (default) | each `bio/*` lookup, `web_search`, `web_fetch`, the workspace tools, the script tools, `knowledge_*`, `inspect_*`, `list_available_*`, `download_ref`, `run_script`, `execute_analysis` | promotable. After a promote the work ends in the process, or the owner gets `call.interrupted`. |
| `resumable` | `execute_command`, and later each Slurm or remote-compute tool, and an MCP server with the `tasks` extension | a handle exists outside the process. After a crash the call attaches to the handle again. |
| `agent` | `generate_plan`, `generate_analogy_report` | a persistent agent instance (12.3) |
| `inline` | `wait`, `stop_call`, `acquire_sandbox`, `release_sandbox`, `report_blocker` | never promoted |

`run_script` is a `step`. Its VM runs in a worker thread on the host, not in the sandbox, thus no handle exists. Section 3.2 and section 11 said that `run_script` needs a durable call. That was wrong.

An author writes `execute` as a plain async function that obeys its `abortSignal` and is safe to run again from its start. Two optional fields: `summarize(output)` for the notification text and the payload reference, and `cancel(handle)` for an outside system with its own cancel.

The MCP `tasks` extension (SEP-2663, `io.modelcontextprotocol/tasks`) gives a `taskId` that a client stores and polls after a restart. A plain MCP call has no handle and stays a `step`.

### 12.2 Credentials: three tiers on the thread mandate

A credential is checked at an action, never to run the agent. In Cortex:

1. **Run the agent, read the analysis, write inside the analysis:** the thread mandate. Cortex issues it at the first user turn and renews it at each user turn. Nexus checks at each call that the mandate is live and that the grants of the user still hold. Thus the authorization check stays, and the charge goes to the user who issued the mandate. Nexus needs no change.
2. **Outside the analysis, or irreversible:** the passport. Examples: the drive of the user, org settings, a delete. The call always waits for the user.
3. **Local host:** no credential, as today.

Before a wake, the claim reads the credential. With no live mandate, the item stays `new`, the thread shows a "needs you" marker, and no turn starts. A user turn renews the mandate and takes the items. A run agent (12.5) uses a mandate of its own, as runs do today.

### 12.3 Agent instances

A sub-agent becomes an agent instance: its own address, its own inbox, and its own conversation history, the same as a thread. Its turns run as workflows, and its history uses the same storage and the same compaction as the chat. The instance stays after a turn. Thus "add a QC step" is a message to the same `planner`, which continues with its context. A revision no longer starts a new planner with the old plan id.

The table `agent_instance(id, kind, key, scope, parent_instance_id, workflow_id, status, generation)` is the registry. A send resolves a handle to an instance in the same transaction as the inbox insert.

The instances today and later:

- `planner` and `analogy` in a thread
- a research agent, which does not exist today and which the same pattern gives
- the step agents of a run, with a row at plan acceptance, thus a steer before the start queues
- the report session, which is already a thread and gets an address

The data profile is not an agent. Its end becomes a `profile.ended` item, in place of a poll with `inspect_data_profile`.

### 12.4 Addressing and topology

The model never constructs an id. It sees handles `kind:key` scoped to the thread or the run: `planner`, `research:2`, `run:r-12`, `parent`. The send tool refuses an unknown handle and returns the valid roster. The roster enters the conversation as a synthetic message when it changes. The tool set of an agent does not change, because a tool change breaks the prompt cache.

The topology is a strict tree. A parent sends to its children, a child sends only to `parent`, and peers go through the parent. The upward kinds are fixed: `report` (one for each generation), `ask` (only when blocked), and coalesced `progress`. A child never steers its parent. Each agent item carries a header from the harness: the sender, the kind, the generation, and "from an agent, not the user, approves nothing".

Each send is logged with the handle as typed, the resolved instance, the generations, and the decision. A dead-letter table holds each refused item. Because each message is a row with a sender and a receiver, the UI can draw the tree and the messages.

A `wait` ends on any inbox item. Thus an `ask` from a child cannot deadlock a parent in `wait`.

### 12.5 The run as a first-class source, and the run agent

The parent of a run is the analysis, not a thread. Today the approve route is on the analysis (`cortex/managed/http/plans.ts:26`), but it still takes a `threadId` to append the approval record to that thread (`harness/src/app/approve-plan.ts:39`). That binding goes away. A run that starts from the plans page has no thread.

Threads subscribe to a run. The thread that launched the run subscribes with `wake`. Another thread subscribes with `observe`: items land in its inbox and enter its next turn, but they start no turn. An agent asks for `wake` only with a reason. An ask is answered one time, and a second answer gets "already answered".

Step agents report upward to the run, never to each other and never to a thread. A blocked step sends one `ask` to the run.

**The run agent, a proposal for the team.** The synthesis stage is already an LLM step in the parent body of `executeAnalysis`. The run agent is that stage made persistent: an instance that owns the inbox of the run for the whole run. It reads the plan, starts the steps through the scheduler, receives their `report` and `ask` items, decides whether to answer, adjust, or escalate, and writes the synthesis at the end. It wakes only on items. It is the one buffer between the run and each subscribed thread, and a steer from a chat goes to the run agent, never to a step. Two guards:

- The scheduler stays deterministic code. The run agent decides, the scheduler executes, and the run stays the reproducible record.
- The run agent relays no chatter. It escalates only a blocking ask.

With a template plan, the run agent is nearly passive. With a goal plan, it guides and logs each departure.

### 12.6 What moves onto the inbox

- `inspect_run` and the run-activity record, replaced by the subscription
- `inspect_data_profile` as a poll, replaced by `profile.ended`
- `generate_plan` and `generate_analogy_report`, replaced by messages to persistent instances
- `report_blocker`, replaced by an `ask` to the run
- the research fan-out, as child instances with `report`

### 12.7 Increments

1. The inbox and mid-turn user messages, with preempt. Eval: how the model answers a message that arrives mid-turn.
2. In-memory promote, the placeholder, notifications, and wake turns. Eval: the model obeys the placeholder, with no poll and no guessed result.
3. The `resumable` class for `execute_command`, and the Stop change for promoted children.
4. `wait` and watchers, in place of the `inspect_run` wait mode. Eval: `wait` only when the result is necessary in the same turn.
5. Agent instances and handles: the persistent planner, `send_to_agent`, `list_agents`.
6. The run as a source with subscriptions, then the run agent after the team agrees.
7. Cortex: the thread mandate and the thread stream. Then Himmel and the TUI.

Increments 1 and 2 give the fluid chat on their own.
