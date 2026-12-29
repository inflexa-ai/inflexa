## MODIFIED Requirements

### Requirement: The data-plan card names the parent of a revised plan

The `data-plan` part MUST have the optional field `parentPlanId`, with the plan id shape `pln-<8hex>`. The schema of the part MUST keep the field, thus the receipt check and the stored card hold it.

The plan card builder MUST set `parentPlanId` when the stored plan has a parent. It MUST omit the field when the plan has no parent. The stored card freezes the field, thus a reload shows the parent that the card showed.

#### Scenario: The card of a revision

- **GIVEN** plan `pln-0000000b`, whose parent is `pln-0000000a`
- **WHEN** `show` shows `pln-0000000b`
- **THEN** the `data-plan` part has `parentPlanId` `pln-0000000a`
- **AND** the stored card of the turn has the same `parentPlanId`

#### Scenario: The card of a first plan

- **WHEN** `show` shows a plan with no parent
- **THEN** the `data-plan` part has no `parentPlanId` key

### Requirement: A stored plan record gives its data-plan part

The harness MUST give a pure function that takes a stored plan record and gives its `data-plan` part. The part MUST hold the card that the plan card builder gives for the same plan, with its `type`. The title is the title of the plan. The part schema MUST accept it, and the part MUST hold only the fields that the schema keeps. The function MUST give `null` when the plan document does not parse, or when the part schema refuses the part.

#### Scenario: The part of a stored revision

- **GIVEN** the record of plan `pln-0000000b`, whose parent is `pln-0000000a`
- **WHEN** the function reads the record
- **THEN** the part has the type `data-plan`, the plan id, the steps, and `parentPlanId` `pln-0000000a`

#### Scenario: A plan that does not parse

- **GIVEN** a record whose document fails the stored plan schema
- **WHEN** the function reads the record
- **THEN** the function gives `null`

### Requirement: read_plan gives the text of a stored plan to the model

The conversation agent MUST hold a `read_plan` tool that reads a stored plan of the analysis of the session by its plan id. The input MUST be `{ planId, stepId? }`. The tool MUST show nothing to the user, because `show` shows the card of a stored plan.

With no step id, the result MUST hold the outline of the plan: the title, the narrative, and for each step the id, the name, the kind, the agent, the question, and the dependencies. The outline of a grounded step MUST also give the grounding status, the template, the claim ids, and the departures. The outline MUST NOT hold the context, the criteria, the packages, or the settings of a step.

With a step id, the result MUST hold that step in full, with its settings. It MUST also hold the claim views of the stored plan that the step cites at the snapshot digest of its grounding. A step id that the plan does not hold MUST give `{ found: false, reason: "step_not_found" }`.

The result MUST name the parent plan of a revision, and the newest plan that names this plan as its parent. An absent plan and a stored plan that does not parse MUST give `plan_not_found` as data, and no error. The tool MUST take the result cap of the loop.

#### Scenario: The outline of a plan

- **GIVEN** a stored plan whose steps hold `grounding.settings` and cite claims
- **WHEN** `read_plan` reads the plan with no step id
- **THEN** the result holds the outline of each step, with its kind and its grounding status, template, claim ids, and departures
- **AND** the result holds no `grounding.settings`

#### Scenario: A named step in full

- **GIVEN** a stored plan with the steps `T1S1` and `T1S2`, and the claim views of the plan
- **WHEN** `read_plan` reads the plan with the step id `T1S2`
- **THEN** the result holds the step `T1S2` in full, with its `grounding.settings`
- **AND** the result holds the claim views that `T1S2` cites, and no other view

#### Scenario: An unknown step

- **WHEN** `read_plan` reads a stored plan with the step id `T9S9`, which the plan does not hold
- **THEN** the result is `{ found: false, reason: "step_not_found" }`

#### Scenario: A plan of another analysis is not found

- **WHEN** `read_plan` reads a plan id that the analysis of the session does not hold
- **THEN** the result is `{ found: false, reason: "plan_not_found" }`

### Requirement: Each act on a plan by its id reads it for a person

`read_plan`, `show`, `execute_analysis`, the launch, the approval, and the retry MUST read the plan for the person of their session.

#### Scenario: A second person does not see a draft

- **GIVEN** a plan of a chat of `u1` that no run names
- **WHEN** `u2` reads it, shows it, starts it, or approves it by its id
- **THEN** each answer is the one of an unknown plan, and no run starts

#### Scenario: Each person sees a plan that ran

- **GIVEN** a plan of a chat of `u1` that a run names
- **WHEN** `u2` reads it or starts it
- **THEN** the read gives the plan, and the start gives a run
