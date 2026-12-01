# Design

## Context

- A run is the DBOS workflow `executeAnalysis`. The scheduler dispatches each ready step as a child workflow and settles it with `DBOS.waitFirst` (`src/workflows/execute-analysis.ts:1296-1560`). A failed or blocked step dooms only its transitive dependents (`:1488-1515`).
- The synthesis runs in the run body after the scheduler, as a one-shot `runWithSalvage` loop (`src/execution/run-synthesis.ts:483`, `src/app/synthesize-run.ts`). Its outcome is `produced`, `skipped_*`, or `failed`, and a failure fails the run (`execute-analysis.ts:1096-1157`).
- A step is one loop in `sandbox-step.ts`. It ends with no tool, or with `report_blocker` (`src/tools/sandbox/report-blocker.ts:27`). Then the post-step pipeline continues its conversation for the file metadata and the summary (`sandbox-step.ts:842-930`).
- The run puts `run.step.done`, `run.step.blocked`, `run.done`, and `run.failed` into each subscribed thread (`src/inbox/run-items.ts`, `execute-analysis.ts:432`). The launch subscribes the launching thread with `wake` (`src/tools/execute-analysis.ts:604-618`).
- An agent instance is a child thread of a chat thread (`src/state/agent-instances.ts`). Its turn runs as the child workflow of a call of its parent (`src/agents/instances.ts:578-622`). An ask waits with a cap of 24 hours (`instances.ts:57`).
- A thread wake starts a turn `notify-<itemId>` on a free thread. Hosts open turns only on threads whose type resolves to an agent.
- The catalog holds the built-in `synthesizer` with its connectors (`src/catalog/builtins.ts:176`).

## Goals / Non-Goals

**Goals:**

- One owner for a run, from the launch to the synthesis, built on the instances.
- The run stays the reproducible record: the DAG is the approved plan, and each departure is a recorded decision.
- The chat hears of a run only when something matters.
- Each intervention is measurable.

**Non-Goals:**

- A change of the DAG during a run, or a retry of a step that reported.
- A new UI. The hosts render the tree from the threads and the items.

## Decisions

### D1. The run agent is an instance thread that is a child of the analysis

The run agent is a row of `cortex_analysis_threads` with the type `run`, no parent thread, and the run id in a new column `run_id`. The launch inserts it in the transaction that inserts the run row. Its handle is `run-` and the first 8 hex digits of the run id. `start_agent` has no `run` role.

Why: an instance is a thread, thus the inbox, the claim, the history, the compaction, and the stream apply. A child of a chat thread would die with that chat, but one plan runs from any thread or from the plans page.

Alternative: `run-N`, numbered in the analysis. Rejected by the user: the run id gives the handle with no counter.

### D2. The thread wake runs the turns of the run agent during the run

An item that wakes puts a free run agent thread into a turn `notify-<itemId>`, as for a chat thread. The resolver gives the run agent for the type `run` only to a turn that the harness starts. A host that opens a turn on the thread gets `agent_unresolved`. Items that arrive during a turn join it at the next step boundary.

The turn runs under the `RunSession` of the run, not under the credential of a thread. The turn reads that session from the input of the run workflow. Thus the run agent uses the mandate of the run.

Why: the run workflow stays a deterministic scheduler, and it waits on no model. A step event, a chat message, and the end of the steps all start the same kind of turn. The run canceler cancels the active turn of the run agent thread with the children of the run.

Alternative: the run body runs the run agent loop. Rejected: the body would wait on two sources at once, the step children and the inbox. `DBOS.waitFirst` takes only workflow handles.

### D3. The scheduler stays deterministic, and it talks to the run agent through the inbox

The scheduler dispatches the DAG as today, and it never waits for the run agent between steps. It puts these items into the inbox of the run agent:

- `step.submitted` when a step submits its summary. It does not wake, and it coalesces per run. The run agent reads it at its next turn.
- `step.reported` when a step reports a blocker. It wakes.
- `step.failed` when a step fails or throws. It wakes.
- `run.steps.ended` when no step runs and none can start. It wakes.

After `run.steps.ended`, the body waits with `DBOS.recv` on the topic `run-agent.outcome` with no deadline. The run agent's `submit` or `report` sends the outcome. The harness sends the outcome `none` when a synthesis turn ends with neither, after one salvage request.

Only a decision wakes the run agent: `step.reported`, `step.failed`, a step `ask`, `run.steps.ended`, and a message from a chat.

Why: a step result never waits for a model, thus a run without asks is as fast as today. A run with no decision costs one turn of the run agent, the synthesis. The run agent reads each result at its next turn, and it can still steer the dependents that run.

### D4. Each plan step is an instance under the run agent

Each dispatched step gets an instance thread of the type `step`, with the run agent thread as its parent. Its key and its handle are the step id. The sandbox-step workflow is the one turn of the step instance. It claims the step thread, and its loop takes the inbox of the step thread at each step boundary.

The step agent has these tools in place of `report_blocker`:

- `ask` to the run agent. The call waits with no cap of its own, because the run agent answers it or escalates it. A stop of the run ends it.
- `progress` to the run agent, coalesced, with no wake.
- `report({ reason })`, the blocker. It is final. The step ends `blocked`, and its dependents are skipped.
- `submit`, the step summary, in the summary continuation only. The task masks it.

Why: one mechanism for the planner, the run agent, and the steps. The post-step pipeline stays a continuation of the conversation of the step.

### D5. The ladder of interventions

The run agent and the step agents obey one ladder. The prompts and the tool descriptions state it in these words:

1. **Answer.** The context of the agent gives the answer. For the run agent, the context is the brief, the latitude, the plan, the results of the other steps, and the methods. The agent does not ask. Most questions of a step end here.
2. **Ask with a fallback.** The question needs a person, and the agent can pick a safe answer within its latitude. It asks, and it gives that answer as the fallback.
3. **Ask with no fallback.** The question needs a person, and no answer within the latitude of the agent is safe.
4. **Report.** No answer can save the work.

The plan was made and approved, thus rungs 3 and 4 are rare. The descriptions tell the agent not to ask unless the question is truly ambiguous.

A step only answers itself, asks the run agent, or reports. The run agent is the buffer between the steps and the chats: it has more context than a step and the overview of the run. Thus it answers most asks itself, and it escalates with rung 2 or 3 only a question that needs a person or the context of a chat.

### D6. The person answers the ask of the run agent

The run agent is a child of the analysis, thus its parent is the person, not a chat. An ask goes to the parent: a planner asks its chat, and the run agent asks the person. A chat that relays the ask can answer in the place of the person, and an agent approves nothing.

`ask({ question, options?, fallback? })` keeps the open ask on the thread of the run agent (`pending_ask_detail`), and puts one `agent.ask` item into each subscribed thread with no wake. A host reads the open asks with `CoreRuntime.runs.openAsksOf(analysisId)` and shows each one as a card: the question, the options, the fallback with its countdown, and the suggestion of a chat. The person answers on the card with `CoreRuntime.runs.answerAsk`: a text, an option, or the fallback now. The first answer wins.

- **With a fallback:** the wait ends at the deadline `runAskFallbackSeconds`, a host setting with the default 86400 (24 hours). At the deadline, the call gives the fallback as the answer, with the note that nobody answered. The run records `fallback_applied` and the departure of the fallback.
- **With no fallback:** the wait has no deadline. The thread shows the attention `approval`. The wait ends only with an answer, or with a stop of the run. The idle removal takes the sandbox machine of each step that waits.
- **Options:** 2 to 4 choices, each with an id and a label. The person picks one or writes an answer. A fallback can pick an option.

A chat does not answer the ask: a message of a chat to a run agent that asks waits as a message. The person can ask the chat for help: the chat calls `suggest_answer`, the suggestion shows on the card, and the person sends it or changes it. A run that started from the plans page needs no chat: the person answers on the card.

Code checks the fallback against the latitude. A fallback is `{ kind: "accept_blocker" }`, `{ kind: "answer", text, departure? }`, or `{ kind: "option", option, departure? }`. Under `fixed`, no departure passes.

### D7. The latitude, the brief, and the departures

`runner_brief` of the plan holds `goal`, `matters`, `limits`, and `latitude`. The latitude is `fixed` or `adapt`.

- Both levels can answer a fact and accept a blocker.
- Only `adapt` can send a step a change of a setting or of a method, within the question and the acceptance criteria of the step.
- No level changes the DAG.

`send_to_agent` of the run agent to a step takes an optional `departure`: the step, the setting or the method, the value, the reason, and the clause of the brief that permits it. Under `fixed`, a send with a departure is refused. Each departure is a row of `cortex_run_decisions`, and the synthesis lists the departures of the run.

A stored plan with no brief launches with `{ latitude: "fixed", goal: <the request or the narrative of the plan> }`. An ad hoc run gets the request of the chat as its goal and `fixed`.

### D8. The metrics of the interventions

The table `cortex_run_decisions (run_id, seq, kind, step_id, actor, latitude, detail jsonb, at)` records each rung that a tool call shows. An answer that a step gives itself makes no call, thus no row. The kinds are these:

- `step_ask`, `step_ask_answered` (by the run agent), `run_ask_fallback`, `run_ask_hard`, `answered_by_person`, `fallback_applied`
- `step_report`, `run_report`, `blocker_accepted`, `departure`

Each row is written in the step of the tool call that makes it, keyed by the call, thus a replay writes no second row. The counter `inflexa.run.decisions` has the attributes `kind`, `latitude`, and `actor`. `CoreRuntime.runs.decisionsOf(runId)` gives the rows to a host.

### D9. The chat side

- The run agent sends `progress` (coalesced, no wake), `ask`, and its report to the subscribed threads. Its report starts with the agent header. It carries the summary of the synthesis and its path, or the reason of the `report`.
- `run.failed` stays. The run body puts it when the run ends `failed` or `canceled`.
- The roster record of a chat lists the run agents that the thread subscribes to and the running run agents of the analysis. Each line gives the handle, the run id, the state, and the step counts.
- The `[Run Activity]` record is removed.
- `inspect_run` stays as a thin ledger read for the conversation agent and the report-session agent. It gives the runs, the run ids, the run agent handles, the step states, and the output locations. It drops the diagnostics, the pause details, and the readiness prose. A question of why goes to the run agent.
- The report session gets no `send_to_agent`. It runs in the process, with no background call and no wake turn, thus it cannot wait for a reply.
- `send_to_agent` from a chat resolves a `run-<hex>` handle among the run agents of the analysis. A step handle from a chat is refused, with the reason `not_a_child`.

### D10. The synthesis

The run agent's `submit` is the synthesis. It keeps every check of `submit_synthesis`: the schema, the step references, the PMIDs that a lookup of the run returned, and the method references. The lookups are the connectors of the catalog agent `runner`. The call policy refuses a `submit` before `run.steps.ended`.

The outcome classes stay: `produced`, `skipped_no_summaries`, `skipped_blocker` (the `report` of the run agent), and `failed`. An ad hoc run has synthesis off, and the run agent ends it with `report` and the result of the step.

### D11. The life after the run

The run agent thread stays. After the end of the run, a message starts a turn as the background call of the `send_to_agent` call, the same as an idle planner. That turn runs under the credential of the sender's thread. The call policy masks the step tools, `submit`, and `ask`. Thus the turn reads and answers, and the synthesis stays final.

### D12. The prompt and the cache

The system prompt of the run agent is a function of its type. The seed carries the plan, the brief, and the orientation of the data profile. The effort is constant. The tools are declared from the first request, and a phase changes only the mask.

### D13. Nothing waits on a run agent that failed

No wait of the run or of a step depends on a run agent that failed. A turn of the run agent fails when it throws, or when its model calls fail after their retries. Then the run ends `failed`:

- The run cancels the steps that run.
- Each open step `ask` ends with an error result.
- The run records the synthesis outcome `failed`.
- The run puts `run.failed` into the subscribed threads.

The rule covers a turn during the run and the synthesis turn. A failure that a person or time can repair pauses the turn first, as for any workflow (`work-pause`). Only a turn that ends failed ends the run. A post-run turn that fails gives an error result to its `send_to_agent` call, and the run does not change.

An ask with no fallback keeps its wait with no deadline. A person decides it, not a failure.

Why: the run agent is the only owner of the run. A run that waits on an owner that is gone holds its machines and its charge with no end.

## Risks

- [The run agent reads a step summary late, because a submit does not wake it.] → A decision wakes it, and it reads each summary then. The synthesis turn reads them all.
- [A run agent that fails leaves the run and its steps with no owner.] → D13: the failure ends the run `failed`.
- [The run agent context grows on a long run.] → The compaction of the thread.
- [An ask with no fallback can hold a run and its charge open for days.] → The attention shows it, and a host can stop the run. The idle removal frees the machines.
- [The model labels a departure dishonestly, or it skips the label.] → The fixed latitude refuses each departure. The evals grade the labels. The record shows each message to a step.
- [The ladder drifts to too many asks.] → The decision metrics, and the eval sets with target ratios.
- [A turn of the run agent that ends while a step asks leaves the step waiting.] → The end of the turn gives one salvage request: answer or escalate each open ask.

## Defaults

- `runAskFallbackSeconds`: 86400 (24 hours).
- The latitude of a stored plan with no brief, and of an ad hoc run: `fixed`.
- A step `ask` has no cap of its own.
- The model of the run agent: the model that the host sets for the synthesis today.
- Runs that started before the change: the old path, behind the patch `run-agent`.
