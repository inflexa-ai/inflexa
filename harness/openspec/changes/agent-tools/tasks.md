# Tasks

## 1. Harness

- [x] 1.1 Numbered instances: `startInstance`, the handle `kind-number`, `instanceByHandle`. Done when: the instance tests show planner-1 and planner-2 in one thread.
- [x] 1.2 `start_agent` and `send_to_agent` over one call path, and the roles of the planner and the analogy agent. Done when: the instance and workflow tests pass.
- [x] 1.3 The planner takes the request and the brief, reads plans with `read_plan`, and submits with `submit`. The planner and the analogy agent end with `report`. Done when: the planner and analogy tests pass.
- [x] 1.4 The report header on the end of an instance call, the handle in the placeholder of an agent call, and the ask text names `send_to_agent`. Done when: the tests assert the texts.
- [x] 1.6 A message to a working agent waits in its inbox: the turn takes it at its next step, and a message at the end of a turn opens a next round. Done when: the instance tests show both.
- [x] 1.7 The list of the agents gives the time of the last activity. Done when: the list test reads it.
- [x] 1.5 The prompts and the descriptions name the new tools. Done when: no source names a removed tool.

## 2. Evals

- [x] 2.1 The cases and the graders use the new tools, and a new set grades the routing of a change and of a new plan.
- [x] 2.2 Run the affected sets and compare. Done when: no regression, or each one recorded with its reason.

## 3. CLI

- [x] 3.1 The TUI lines name the role of a start and the handle of a message and of a report.

## 4. Integration

- [x] 4.1 `tsc`, lint, the duplicate check, and the full suites of the harness and the CLI one time.
