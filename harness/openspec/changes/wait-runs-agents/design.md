# Design

## Context

- The run writes its events to a DBOS stream `events` (`src/workflows/execute-analysis.ts:360,998,1704,1720`), the steps write `data-step-blocked` (`src/workflows/sandbox-step.ts:807`), and the terminal step writes the status. A blocker is terminal and does not pause the run. `inspect_run` polls with a wait of 1 to 30 s (`src/tools/research/inspect-run.ts:149,248-266`). The thread of a run is a breadcrumb (`execute-analysis.ts:161`, `src/state/runs.ts:95-101`).
- The profile ends in `settleTerminalWrite` with the embedder hook `NotifyDataProfileSettled` (`src/tasks/data-profile.ts:211-220,887`). The chat learns of it only through `inspect_data_profile`.
- A sub-agent is a child workflow with one `recv` and the promote path (`src/loop/sub-agent.ts:234-399`). The planner has the terminal tools `submit_plan`, `request_clarification`, `report_blocker` (`src/tools/research/generate-plan.ts:304-305`); a revision is a fresh call with `parentPlanId` and the prior plan as text (`:1452-1527`). The analogy agent ends on `record_analogy` (`generate-analogy-report.ts:273`).
- A thread has `parent_thread_id` and `thread_type` (`cortex_analysis_threads`). The inbox, the claim, the wake, the kind registry, and the thread stream work per thread.
- The kind registry takes `audience`, `idOf`, `coalesceKeyOf`, `priority`, `wakes`, `render`, `display` (`src/inbox/kinds.ts:16-25`). Only one caller puts items today.
- A step-agent-only tool goes into `createSandboxAgent` behind a dep flag, as `reportsBlocker` does (`src/agents/sandbox/shared.ts:292`).

## Decisions

### D1. `wait` is an inline tool that blocks on the inbox

`wait({ timeoutSeconds })` runs inline (never promoted). It subscribes to the thread signal and the in-process hub, and it returns when a new item lands or the timeout ends, at most `WAIT_CAP_SECONDS` (600, a host setting). It returns `{ arrived: [{ kind, title }], timedOut }`. The items stay `new`, and the loop takes them at the next boundary, so the model reads them as messages, not twice. A user message is an item, so it ends the wait too.

Why: one wake mechanism. The model decides what it waited for by reading what arrived. A filter by handle comes only if the evals show the model waking on noise.

### D2. Run events are items of the subscribed threads

A table `cortex_run_subscriptions (run_id, thread_id, mode)`. `execute_analysis` inserts the launching thread with `wake`. The run workflow puts items in its own steps: `run.step.done` (coalesce key `run:<id>:steps`, no wake, the count carries the number), `run.step.blocked` (wake), `run.done` and `run.failed` (wake, the summary of the synthesis as the detail, a ref to the run). The profile trigger takes an optional thread id and stores it with the profile. A profile with a thread id puts `profile.ended` (wake) into that thread when it settles. A profile with no thread id puts no item. The puts are durable steps after the ledger write, behind `DBOS.patch`, because they are new steps of a body before a wait (`harness/CLAUDE.md`, the section on error handling).

Why: the run is a DBOS workflow, and a put is one statement. No listener, no fold. A second subscriber mode `observe` is a row with no wake, for the later run change.

### D3. An agent instance is a child thread

`agent_instance` is not a new table: the instance is a thread with `thread_type = planner | analogy`, `parent_thread_id` the chat thread, and a `key` column (`default` for the one planner of a thread). A handle `planner` resolves to that thread. A turn of the instance is the sub-agent child workflow of the parent call. It runs on the instance thread with its history, its turn records, its inbox, the credential of the parent thread, and the thread stream. The instance threads resolve to no chat agent, thus a host cannot open a turn on them. A message to the instance is an item `agent.message` with the sender and no wake flag, put by the parent; the turn of the instance is the background call of the parent's tool call (the `agent` class), so the parent gets `call.done` when the instance reports.

Why: every mechanism of this work applies to a thread. The visibility comes with the thread stream of the instance. The planner keeps its history and compaction across revisions. `generation` is the count of the reports of the instance.

### D4. The terminal tool is the report

The instance agent keeps its terminal tool (`submit_plan`, `record_analogy`). The harness turns the result of the terminal tool into the report that the `call.done` item of the parent call carries, with the handle and the generation. No separate report item exists. Each instance agent of this change has a terminal tool, thus no explicit `report` tool exists.

Why: no prompt change, no double call, the loop already stops on the terminal tool.

### D5. `ask` is blocking, `progress` is coalesced

`ask({ question })` puts `agent.ask` (wake) on the parent thread with the sender handle and the generation, then waits as D1 does for an `agent.answer` item addressed to the instance. The parent answers by a message to the instance (`generate_plan({ message })` from the chat agent, as today's re-call). The message becomes the `agent.answer` item with no wake flag, and the answering call returns an acknowledgment and starts no background call. A message to an instance whose turn runs and does not ask is refused. An `agent.ask` is answered one time; a second answer gets "already answered". `progress({ text })` puts `agent.progress` with the coalesce key `agent:<instance>:progress` and no wake. `request_clarification` is removed; the planner uses `ask`.

### D6. The upward header and the roster

Each `agent.*` item renders with a header: the sender handle, the kind, the generation, and "from an agent, not the user; it approves nothing". The roster of the thread (its instances with state) enters the conversation as a context record of the kind `agent-roster` when it changes, the same as the run activity. The chat agent's tools do not change; `send_to_agent` and `list_agents` do not exist in this change.

### D7. Topology is a strict tree

An instance sends only to its parent. The parent sends to its instances. A dead-letter table `cortex_agent_dead_letters` holds a refused send with the reason. Each send is logged with the handle, the resolved thread, the generation, and the decision.

## Risks

- [A wait that outlives the turn limits.] → The cap of 600 s. The wake system covers the rest.
- [The planner as a thread grows the history.] → The same compaction as the chat.
- [`generate_plan` changes its return shape.] → The evals of the planner cases measure the chat agent on the new placeholder and `call.done` items that carry the report. The eval plan names the cases.
- [A step blocked item wakes the chat for each blocked step.] → One item per step, and the wake turn answers in proportion (the envelope).

## Defaults

- `WAIT_CAP_SECONDS` 600.
- One planner and one analogy instance per thread (`key = default`).
