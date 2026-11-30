# Spec Delta

## MODIFIED Requirements

### Requirement: A background call is a kind of work

A background call MUST list as work of the kind `call` with its tool, its turn, its start time, its state, its short id, and its deadline when one exists. A stop of that work MUST stop the call and not the turn. The list MUST give the same fields as the background descriptor of the thread stream.

#### Scenario: A promoted call lists as work

- **GIVEN** a promoted call
- **WHEN** the host lists the work of the analysis
- **THEN** the list holds the call with its tool, its turn, its state, and its short id

#### Scenario: A stop of the call keeps the turn

- **GIVEN** a promoted call and its turn
- **WHEN** the host stops the work of the call
- **THEN** the call row is `canceled`, and the turn runs on
