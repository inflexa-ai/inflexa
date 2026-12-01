# Proposal: start and address agents with two general tools

## Why

The change `wait-runs-agents` made the planner and the analogy agent persistent agent instances. But each kept its own tool: `generate_plan` and `generate_analogy_report` both started the agent and carried every later message to it through a `message` field. Thus the agent-to-agent communication went through tools of one agent each, and an improvement of the communication primitives did not reach them. The planner of a thread was also one instance (`default`), so a different plan replaced the context of the earlier one.

## What changes

- **`start_agent({ role, brief, request? })`**: one tool starts a new agent instance of a role. The roles are `planner` and `analogy`. A planner also takes `request`, the request of the user in the words of the user, which the plan stores. Each start makes a new instance with the next number of its role, for example `planner-2`. An instance lives as long as its thread. The run agent is no role: a launch starts it (a later change).
- **`send_to_agent({ to, message })`**: one tool sends every later message to an instance by its handle: a change of its task, or the answer to its question. It replaces the `message` field.
- **No structured planner input**: the analyst notes, the prior runs, and the constraints go into the brief. `parentPlanId` is gone: a revision goes to the planner that made the plan, and a brief can name an earlier plan, which the planner reads with `read_plan`.
- **Consistent terminal names**: the planner submits with `submit`, and an instance that ends with no result calls `report` (was `report_blocker`). The sandbox step agent and the synthesizer keep `report_blocker` until the run agent change.
- **The report reads as a message from an agent**: the result of a call that ran a turn of an instance starts with the header of a report (`[from planner-2, report, generation 1] ...`).

**BREAKING**: `generate_plan` and `generate_analogy_report` are gone. `submit_plan` is now `submit`. A planner that started before the change finishes on its old path, and a replay of its run still selects a `submit_plan` call.

## Out of scope

- The run agent, the step agents as instances, and `report_blocker` of the steps and the synthesizer.
- A general rework of the prompts. The prompts change only where they name a removed tool.

## Note on the specs

The requirements that the change `wait-runs-agents` adds or modifies are edited in that change, because it is not archived yet. This change modifies the requirements of the main specs that name the removed tools.
