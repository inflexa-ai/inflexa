## MODIFIED Requirements

### Requirement: The chat shows the plan of a planner

A planner MUST NOT emit a `data-plan` part, in the call and in the background. The report of a planner gives the planId and the outline of the plan. The conversation prompt MUST tell the agent to show the plan with `show` when the planner reports. The claim views of an accepted plan MUST be on the stored plan, thus the card of `show` carries them. The result that the model gets MUST give only the titles of the claims.

#### Scenario: A completed plan shows no card by itself

- **WHEN** a planner ends with `plan_complete` for the plan `pln-1a2b3c4d`
- **THEN** the call emits no `data-plan` part, and the report gives `pln-1a2b3c4d`

#### Scenario: The stored card carries the claim views

- **GIVEN** a planner that submits a plan whose step cites `R-0001@e7d0`
- **WHEN** the planner ends with `plan_complete`
- **THEN** the `data-plan` part of the stored plan holds the view of `R-0001@e7d0`
- **AND** the result that the model gets has no `claimViews` key
