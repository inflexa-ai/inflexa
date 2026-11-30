# Tasks

Base: the branch `feat/thread-stream` (PR #940, which holds PR #939). The coordinator rebases onto `main` after those merge. Evals first, as in the inbox change: a case set per new prompt surface, with the baseline before the implementation.

## 0. The spec deltas

- [x] 0.1 Write the delta specs under `specs/` for each capability that this change touches (the new `wait` tool, `run-inspection` without the wait mode, `conversation-run-awareness` without the pull-only sentence, the inbox kinds, the agent instances, the thread stream of an instance). Done when: `openspec validate wait-runs-agents --strict` passes.

## 1. Evals before the implementation

- [ ] 1.1 `wait-usage`: a history where a run was launched and the user asks for the result now, the agent must call `wait` (not `inspect_run` in a loop); a counter-case where the user asks something else, the agent must not wait. Baseline on the current tools.
- [ ] 1.2 `run-item-proportion`: a wake turn opened by `run.step.done` (coalesced, 3 steps) and one by `run.step.blocked`; the reply is in proportion; a blocked step gets one next step, no new plan on its own.
- [ ] 1.3 `agent-report`: the chat receives the `call.done` of a planner instance with the report; the reply presents the plan and asks for approval, as today.
- [ ] 1.4 `agent-ask`: the chat receives `agent.ask` from the planner ("which organism?"); the reply asks the user, and the next turn answers the planner through `generate_plan({ message })`, not a new plan from scratch.

## 2. `wait`

- [x] 2.1 The tool (inline), the subscription to the thread signal and the hub, the cap, the result shape, the items left `new`. Done when: a test shows a wait that ends on a put from another pool, a timeout, and a user message.
- [x] 2.2 Remove the wait mode of `inspect_run`, update its description and the spec `run-inspection`. Done when: the tool tests pass.

## 3. Run and profile events

- [ ] 3.1 `cortex_run_subscriptions` and the insert at launch. Done when: the launch test shows the row.
- [ ] 3.2 The kinds `run.step.done`, `run.step.blocked`, `run.done`, `run.failed`, `profile.ended` in the registry, with their texts and displays. Done when: the registry tests pass.
- [ ] 3.3 The puts in the run workflow and the profile, as durable steps after the ledger writes. Done when: a run test shows the items in the launching thread, the coalesced step count, and the wake turn after `run.done`.
- [ ] 3.4 Remove "Run completion remains pull-only" through the delta; keep the `[Run Activity]` block. Done when: the spec validates.

## 4. Agent instances

- [ ] 4.1 The instance thread: `thread_type` planner and analogy, `key`, the handle resolution, the roster view. Done when: the state tests pass.
- [ ] 4.2 `generate_plan` and `generate_analogy_report` send `agent.message` to the instance and run its turn as the background call of the `agent` class; the terminal tool result becomes the report in the `call.done` item of the parent call, with the handle and the generation. Done when: the test shows a plan, a revision that continues the same instance with its history, and the report items with generations.
- [ ] 4.3 `ask`, `progress`, and the explicit `report` for the instance agents; the header and the roster context record; the dead-letter table and the send log. Done when: the tests show a blocking ask answered by a message, a second answer refused, a coalesced progress, and a refused send in the dead-letter table.
- [ ] 4.4 The thread stream of an instance and the `agent.*` items in the parent stream (the client draws the lines and the tree). Done when: the stream test shows the exchange.

## 5. Integration

- [ ] 5.1 Run the eval sets against the branch and compare. Done when: no regression, or each one recorded with its reason.
- [ ] 5.2 `tsc`, format, `bun test` one time. Done when: green.
- [ ] 5.3 `harness/CLAUDE.md` and `CONTEXT.md`. Done when: the sections name the modules.
