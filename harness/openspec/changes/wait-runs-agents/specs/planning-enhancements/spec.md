# Spec Delta

## Purpose

Analysis plans are produced by the planner agent instances of a thread. `start_agent` with
the role planner starts a planner (`src/tools/research/generate-plan.ts`), and
`send_to_agent` sends it a later message. Each call runs a turn of the planner as a
background call. The planner drives its loop through `runWithSalvage`, and it
communicates its result only through tool calls. Its text reply is discarded, and the
tool selects the outcome from the recorded results of the terminal tool calls. The
terminal set is `submit` and `report`. `ask` and `progress` send to the
parent thread and record no outcome. The whole turn is bounded by one wall-clock guard,
merged with the abort signal of the caller.

## MODIFIED Requirements

### Requirement: The tool returns a typed outcome and never throws

The planner turn SHALL translate the recorded outcome into a `PlanningAgentOutput` whose
`event` is one of `"plan_complete"` or `"error"`, and it SHALL NOT throw. The
`PlanningAgentOutput` is the report that the `call.done` item of the parent call carries
(see the agent-instances capability).

The tool SHALL also **record** that outcome through an injected `Logger`, exactly once per
invocation, carrying the outcome kind, the elapsed wall-clock of the invocation, and the
`analysisId`.

The record's level SHALL follow the outcome rather than the return type, which is uniformly
`ok(...)`: a submitted plan is the tool working as designed and
SHALL be recorded at `info`; a reported blocker SHALL be recorded at `warn`; and an invocation that
produced no plan through failure — the wall-clock guard elapsing, the invocation being cancelled, a
thrown loop error, a persistence failure, or a run that ended with no terminal outcome recorded —
SHALL be recorded at `error`, distinguishing which of those occurred.

The elapsed wall-clock is recorded because it is what separates a planner that gave up early from
one still working when the guard cut it, and the fixed guard makes the number interpretable
without any other context.

#### Scenario: Successful plan

- **WHEN** the planner submits a valid plan
- **THEN** the report in the `call.done` item of the parent call is `{ event: "plan_complete", planId, plan, claims? }`
- **AND** the `plan` of the output is the outline of the plan that `read_plan` gives with no step id
- **AND** the `plan` of the output has no `grounding.settings` on a step, because the stored plan and the plan card hold them
- **AND** `claims` gives the id, the title, and the strength of each claim view that the stored plan keeps
- **AND** `claims` is absent when the plan keeps no view

#### Scenario: Clarification needed

- **WHEN** the planner calls `ask`
- **THEN** the inbox of the parent holds one `agent.ask` item, and the turn of the instance waits for the answer

#### Scenario: Blocker or failure

- **WHEN** the planner calls `report`, or persistence fails, or the invocation times out or is cancelled
- **THEN** the output is an `{ event: "error", error }` data result and no exception is thrown

#### Scenario: A successful invocation is recorded once

- **WHEN** the planner submits a valid plan
- **THEN** exactly one outcome record is written at `info`, carrying the outcome kind, the elapsed wall-clock, and the `analysisId`

#### Scenario: Each failure shape is distinguishable in the record

- **GIVEN** an invocation that ends without a terminal outcome, and one whose wall-clock guard elapses
- **WHEN** each is recorded
- **THEN** both are written at `error` and the records distinguish the two causes from each other

#### Scenario: A blocker is recorded as degraded, not failed

- **WHEN** the planner calls `report`
- **THEN** the outcome record is written at `warn`

### Requirement: The planner submits through terminal tools, and an accepted plan ends its run

The planner MUST declare its search tools first and the terminal tools `submit` and `report` last. The instance tools `ask` and `progress` come before the terminal tools. `submit` checks a candidate. It gives back `{ accepted: true, steps }` with the count of the steps, or the structured issues. The call record of an accepted submission MUST hold the plan, and the model does not read it. A candidate that arrives as a JSON-encoded string MUST be decoded before the check. A request that ends with an accepted plan MUST end the run, and the salvage request too. No other terminal tool ends the run, and no terminal tool writes to the database.

#### Scenario: A refused candidate gets its issues

- **WHEN** the planner submits a candidate that fails the check
- **THEN** the call gives back the issues, and the planner can submit again

#### Scenario: A plan that arrives as a JSON-encoded string

- **WHEN** the planner submits a valid plan as a JSON-encoded string
- **THEN** the call decodes it and accepts the plan

#### Scenario: An accepted plan ends the run

- **WHEN** the planner submits a valid plan
- **THEN** the run sends no more requests, and the call record holds the plan

#### Scenario: The knowledge tools ride with the search tools

- **GIVEN** a `GeneratePlanDeps` with a knowledge client
- **WHEN** the planner tools are built
- **THEN** the list holds `knowledge_recommend`, `knowledge_claims`, and `knowledge_check` before the terminal tools

### Requirement: The tool persists the selected plan after the run

After the run, the planner turn MUST select the outcome: the last accepted plan, else the first blocker. It MUST persist an accepted plan once, under an id that a rerun gives again. The host MUST stamp the snapshot of each grounded step from the knowledge answer of the run. It MUST also fill an absent template and absent settings of a skeleton step (see the knowledge-plane-tools spec). The model does not copy them.

#### Scenario: A rerun persists no second plan

- **WHEN** the persist of a selected plan runs two times for the same call
- **THEN** the database holds one plan for that call

#### Scenario: The host fills the grounding

- **GIVEN** a run whose `knowledge_recommend` answer named a snapshot and a template
- **WHEN** the plan persists
- **THEN** each grounded step carries that snapshot, whatever the candidate held, and a skeleton step that held no template carries that template

### Requirement: The planner run is capped, with one salvage request

The planner run MUST have a step cap that `PLANNER_MAX_ITERATIONS` owns. When the run ends with no outcome, and it was not aborted, one salvage request MUST follow. Only the terminal tools can run in it. When the salvage gives no outcome, the tool returns an `error` event that states that the planner produced no outcome.

#### Scenario: A salvage after the cap

- **WHEN** the planner reaches its cap with no outcome
- **THEN** one salvage request follows, and only `submit` and `report` can run in it
