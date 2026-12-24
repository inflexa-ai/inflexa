## ADDED Requirements

### Requirement: A plan is a draft of its chat until a run names it

A read of a plan for a person MUST give the plan only when one of these conditions is true:

- the plan has no stored chat
- the chat of the plan is a chat of the same analysis, and it belongs to the person
- a run of the analysis names the plan

Each other read for a person MUST give the answer of an unknown plan. Each read MUST name its viewer: a person, or the system, which sees each plan.

#### Scenario: The person of the chat sees the draft

- **GIVEN** a plan of a chat of `u1` that no run names
- **WHEN** `u1` reads it from a different chat of the same analysis
- **THEN** the read gives the plan

#### Scenario: A plan with no stored chat

- **GIVEN** a plan with no stored chat that no run names
- **WHEN** `u2` reads it
- **THEN** the read gives the plan

### Requirement: Each act on a plan by its id reads it for a person

`read_plan`, `show_plan`, `execute_analysis`, the launch, the approval, and the retry MUST read the plan for the person of their session.

#### Scenario: A second person does not see a draft

- **GIVEN** a plan of a chat of `u1` that no run names
- **WHEN** `u2` reads it, shows it, starts it, or approves it by its id
- **THEN** each answer is the one of an unknown plan, and no run starts

#### Scenario: Each person sees a plan that ran

- **GIVEN** a plan of a chat of `u1` that a run names
- **WHEN** `u2` reads it or starts it
- **THEN** the read gives the plan, and the start gives a run

### Requirement: A read names no plan that the person does not see

`supersededBy` of a read for a person MUST count only a revision that the person sees. `parentPlanId` of a read for a person MUST be `null` when the person does not see the parent.

#### Scenario: A hidden revision does not replace a plan

- **GIVEN** a plan that a run names, and a revision of it in a chat of `u1` that no run names
- **WHEN** `u2` reads the plan
- **THEN** `supersededBy` is `null`
- **AND** for `u1` it is the id of the revision

#### Scenario: A hidden parent has no name

- **GIVEN** a draft of a chat of `u1`, and a revision of it that a run names
- **WHEN** `u2` reads the revision
- **THEN** `parentPlanId` is `null`

### Requirement: An ad hoc plan belongs to the chat of its call

An ad hoc plan MUST store the chat of its call. Thus a launch that fails leaves a draft of that chat. An ad hoc call MUST read its stored plan for the person of the call. A call MUST start no run when its plan id is the id of a draft of another person.

#### Scenario: The ad hoc plan of a failed launch

- **GIVEN** an ad hoc plan of a chat of `u1` whose launch the authorizer refused
- **WHEN** `u2` reads it
- **THEN** the read gives the answer of an unknown plan

#### Scenario: Two calls give one plan id

- **GIVEN** the ad hoc draft of a chat of `u1`
- **WHEN** an ad hoc call of `u2` gives the same plan id
- **THEN** the call fails, and no run starts

## MODIFIED Requirements

### Requirement: The plan store gives the waiting plans of a person

The harness MUST export `queryWaitingPlans`, which takes a list of analysis ids and the user id of a person. A plan MUST be in the answer only when each of these conditions is true:

- its analysis is in the list
- its thread is live and belongs to the person
- no run of any status names the plan
- no plan of the same analysis names the plan as its parent
- its chat is not silent
- it is no ad hoc plan

A message after the plan MUST NOT end the wait. The access to the analyses stays with the host.

#### Scenario: A plan with no run waits

- **GIVEN** a plan of the chat of `u1` with no run, and a later message in that chat
- **WHEN** a host reads the waiting plans of `u1`
- **THEN** the plan is in the answer

#### Scenario: A run ends the wait

- **GIVEN** a plan whose only run failed
- **WHEN** a host reads the waiting plans
- **THEN** the plan is not in the answer

#### Scenario: A newer plan replaces the plan

- **GIVEN** plan `pln-0000000a`, and plan `pln-0000000b` whose parent is `pln-0000000a`
- **WHEN** a host reads the waiting plans
- **THEN** only `pln-0000000b` is in the answer

#### Scenario: The plan of a different person

- **GIVEN** a plan of the chat of `u2`
- **WHEN** a host reads the waiting plans of `u1`
- **THEN** the plan is not in the answer

#### Scenario: A plan with no chat, and a plan of an archived chat

- **GIVEN** a plan with no thread, and a plan whose thread is archived
- **WHEN** a host reads the waiting plans
- **THEN** neither is in the answer

#### Scenario: An ad hoc plan does not wait

- **GIVEN** an ad hoc plan of a chat of `u1`, whose launch failed
- **WHEN** a host reads the waiting plans of `u1`
- **THEN** the plan is not in the answer
