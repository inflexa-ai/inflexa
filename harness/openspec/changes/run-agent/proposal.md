# Proposal: the run agent, one owner for a run

## Why

A run is a deterministic workflow today, with an LLM only at its last stage, the synthesis. Nothing between the plan and the synthesis can answer a step that lacks a fact. A step that meets an unforeseen fact either guesses or ends blocked, and the chat hears of each blocked step through `run.step.blocked`. The chat follows a run through `inspect_run` and the `[Run Activity]` record. It cannot steer a run that runs.

The agent-to-agent mechanism exists now (`wait-runs-agents`, `agent-tools`). An agent instance is a thread with an inbox, a handle, and a parent. It talks upward only through `ask`, `progress`, and its report. This change makes the LLM of the synthesis a persistent agent instance that owns the run from the launch to the synthesis: the run agent.

The role in one line: the run agent is the only agent that talks to the steps, and the only agent that the chat talks to about the run.

## What changes

- **The planner writes a brief for the runner.** `submit` of the planner carries `runner_brief`: the goal, what matters, the limits, and the latitude (`fixed` or `adapt`). The plan stores it.
- **Each launch starts a run agent.** Each launch of a plan or of an ad hoc step starts a new run agent with the handle `run-<first 8 hex of the run id>`. Its thread is a child of the analysis, not of a chat thread. It is seeded with the plan and the brief. `start_agent` cannot start one.
- **The scheduler stays deterministic code.** It dispatches the DAG as today. The run agent never changes the DAG: a new or removed step is a plan change, which goes to the chat and the planner.
- **Each plan step is an agent instance under the run agent.** The handle of a step is its step id. A step `ask`s the run agent, sends `progress`, ends with `submit` (its step summary) or `report` (its blocker). `report_blocker` is gone. A step `report` is final.
- **The run agent buffers the steps.** It answers a step from its own context and latitude. It asks the chat only when it needs a person or the context of the chat. Its `ask` to the chat has an optional `fallback`. An ask with a fallback continues at a deadline that a host sets, 24 hours by default. An ask with no fallback blocks its branch with no deadline.
- **A ladder of interventions, with metrics.** The prompts and the tool descriptions define one ladder: answer, then ask with a fallback, then ask with no fallback, then report. Each rung, each fallback that applied, and each departure from the plan is a row of `cortex_run_decisions` and an OTel counter.
- **The run agent writes the synthesis.** Its `submit` is the synthesis, with the checks of `submit_synthesis`. Its `report` ends the run with no synthesis. The one-shot synthesis stage goes away.
- **Threads subscribe to a run.** The launching thread subscribes with wake, and each other chat can subscribe to observe. The run agent sends `progress`, `ask`, and its report to the subscribed threads. These items replace `run.step.done`, `run.step.blocked`, and `run.done`. `run.failed` stays for an end that the run agent cannot report.
- **A chat steers the run through the run agent.** Each chat of the analysis can send to `run-<hex>` with `send_to_agent`. A chat never sends to a step.
- **The run agent stays after the run.** A later message starts a turn that answers questions about the run. That turn starts no step, and the synthesis stays final.
- **The roster replaces the run activity.** The roster record of a chat lists the run agents with their state and their step counts.
- **`inspect_run` becomes a thin ledger read.** It gives the runs, the run id, the handle of each run agent, and the output locations. It gives no diagnostics and no pause details. The conversation agent and the report-session agent keep it.

**BREAKING**:

- `inspect_run` loses its diagnostic fields, its pause details, and its readiness states. The `[Run Activity]` context record is removed.
- `report_blocker` is removed from the step agents and from the synthesis. A step reports its blocker with `report`.
- `submit_synthesis` is the `submit` of the run agent. The synthesis stage of the run body (`synthesizeRun`, `generateRunSynthesis`) is removed.
- The inbox kinds `run.step.done`, `run.step.blocked`, and `run.done` are removed.
- The built-in catalog agent `synthesizer` becomes `runner`, with the role `run`.

A run that started before the change finishes on its old path (`DBOS.patch`).

## Out of scope

- A change of the DAG during a run.
- A retry of a step that reported a blocker. A new run of the plan, or a new plan, does that.
- The rendering of the agent tree in the CLI and in the managed host. The harness gives the threads, the items, and the attention.

## Capabilities

### New Capabilities

- `run-agent`: the run agent and its step instances. It covers the runner brief, the latitude, the departures, and the ladder with its metrics. It also covers the subscriptions, the synthesis, and the life after the run.

### Modified Capabilities

- `run-inspection`: `inspect_run` becomes a thin read of the runs, their run agents, and their output locations.
- `conversation-run-awareness`: the run activity record is removed, and the launch contract names `wait` and the run agent.
- `run-synthesizer`: the run agent holds the synthesis tools, and the stage in the run body is removed.
- `run-synthesis-blocker-discipline`: `report_blocker` and `submit_synthesis` become `report` and `submit` of the run agent.
- `run-synthesis-outcome`: the run agent gives the classified outcome.
- `harness-sandbox-agents`: a step agent ends with `submit` or `report`, and it can `ask` and send `progress`.
- `step-execution-tracking`: the synthesis row names the run agent.
- `thread-agent-resolution`: the run and step thread types resolve to no host turn.
- `tool-call-values` and `harness-tools`: the tool lists name the run agent.
- `per-agent-tool-allowlist` and `agent-catalog`: the role tools of an executor and the `run` role.
- `run-events`: the run items of the steps and of the run end are removed.

## Note on the specs

The capabilities `agent-instances`, `run-events`, and `wait-tool` come from the change `wait-runs-agents`, which is not archived. This change archives after `wait-runs-agents`, `agent-tools`, and `agent-catalog`. Its `run-agent` spec states how the run agent extends the instances and replaces the run items. Its deltas of `run-events` remove the requirements that `wait-runs-agents` adds.
