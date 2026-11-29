# Spec Delta

## MODIFIED Requirements

### Requirement: A child gives its usage to the total of the turn

The result of a child MUST carry the usage of its model calls. The caller MUST add that usage to the total of the turn when the child ends inside the turn. A promoted child ends after its turn. Its usage goes into its `call.done` item and into the ledger of each call, and not into the total of the turn. The input of a child MUST hold no credential of a request.

#### Scenario: The turn total holds the planner

- **WHEN** a turn calls `generate_plan`, and the planner makes three model calls
- **THEN** the finish of the turn holds the tokens of the root calls and of the three planner calls

#### Scenario: A promoted planner reports its usage in its item

- **GIVEN** a planner that a user message promoted, and that makes three model calls after its turn ended
- **WHEN** the planner ends
- **THEN** the `call.done` item carries the usage of the three calls, and the finish of the turn does not hold them
- **AND** the ledger of the thread holds one row for each of the three calls

## ADDED Requirements

### Requirement: A promoted child survives the stop of its turn

A stop of a turn MUST cancel each child of the turn that is not promoted. It MUST NOT cancel a promoted child. A stop of the background call of a promoted child MUST cancel the child, and its usage rows MUST stay.

#### Scenario: A stop cancels only the children that are not promoted

- **GIVEN** a turn with a promoted planner and an analogy child that is not promoted
- **WHEN** the host stops the turn
- **THEN** the analogy child is `CANCELLED`, and the planner continues

#### Scenario: A stop of the call cancels the child

- **GIVEN** a promoted planner that made two model calls
- **WHEN** the host stops the background call of the planner
- **THEN** the child is `CANCELLED`, the inbox holds one `call.canceled` item, and the ledger keeps the two usage rows
