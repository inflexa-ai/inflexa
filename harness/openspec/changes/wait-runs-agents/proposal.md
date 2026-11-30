# Proposal: wait, run events, and agent instances

## Why

The chat agent learns of a run only when it polls `inspect_run`, and of a data profile only through `inspect_data_profile`. The spec `conversation-run-awareness` says that a run completion is pull-only, because no push existed. The inbox exists now. A planner revision starts a fresh planner with the old plan as text, so the planner keeps no context between revisions, and a clarification travels through the chat as a tool result. The design settled handles, a strict tree, fixed upward kinds, and persistent agent instances. This change does the first slice: the `wait` tool, the run and profile events as inbox items for the thread that launched them, and the planner and the analogy agent as persistent instances with `report`, `ask`, and `progress`.

## What changes

- **`wait`**: a tool of the chat agent. `wait({ timeoutSeconds })` blocks the turn until a new inbox item arrives or the timeout ends, at most the cap of the host (10 min by default). It gives the count and the kinds of the items that arrived, and the items enter the next request as messages. A user message ends a wait too. `inspect_run` loses its wait mode.
- **Run events as items**: the thread that launches a run subscribes with `wake`. The run writes `run.done` and `run.failed` (wake), `run.step.blocked` (wake), and `run.step.done` (coalesced per run, no wake) into the inbox of each subscribed thread. The profile trigger takes an optional thread id, and a profile with a thread id writes `profile.ended` (wake) into that thread. `conversation-run-awareness` loses "Run completion remains pull-only". The `[Run Activity]` block stays.
- **Agent instances**: an instance is a child thread (`parent_thread_id`, a `thread_type` per kind) with its own inbox, turns, history, and stream. `generate_plan` sends a message to the `planner` instance of the thread and starts or continues its turn as a background call. A revision and a clarification answer are messages to the same instance, which keeps its context. `generate_analogy_report` does the same for `analogy`. The child tools: `report` (the result of the terminal tool `submit_plan` or `record_analogy` becomes the report that the `call.done` item of the parent call carries, with the handle and the generation; an explicit `report` tool exists for an agent with no terminal tool), `ask` (puts an `agent.ask` item on the parent thread with wake, then waits for the `agent.answer` item; the answering call returns an acknowledgment and starts no background call), `progress` (a coalesced `agent.progress` item, no wake). `request_clarification` becomes `ask`.
- **Visibility**: each agent message is an inbox item with a sender and a receiver, so the thread stream and the agent instance stream show the exchange. `attention` does not produce `ask` yet.

**BREAKING**: `inspect_run` has no wait mode. `request_clarification` is gone from the planner. The planner result is the report in the `call.done` item of a background call, not the return of `generate_plan`.

## Out of scope

- The run agent, step agents as instances, and a subscription of a second thread (`observe`). They come with the run change after the team decides on the run agent.
- A research agent. The same pattern gives it later.
- `send_to_agent` for the chat agent: the existing tools map to instance messages.
