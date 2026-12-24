## MODIFIED Requirements

### Requirement: The run launcher starts work only in a transaction

`RunLauncher` SHALL have one method, `launchWith`, which commits the rows of its caller and the enqueue of the workflow in one transaction. When the caller gives no input for the workflow, the rows SHALL commit and no workflow SHALL start, and the result SHALL say it. A start SHALL be able to name a queue with its limit, and a priority in that queue. The launcher SHALL write the limit that the caller gives. With no queue, the workflow SHALL go into the queue of the runs. A start SHALL be able to name the run whose row its caller ended. The launcher SHALL then enqueue the workflow that ends the work of that run in the same transaction (see the `run-cancellation` capability).

#### Scenario: Rows with no start

- **WHEN** a caller of `launchWith` writes a row and gives no input
- **THEN** the row is committed, no workflow exists under the id, and the result says that nothing started

#### Scenario: A queue with a limit and a priority

- **GIVEN** a queue with the limit 2, two workflows of it that run, and two that wait with the priorities 5 and 1
- **WHEN** one of the workflows ends
- **THEN** the workflow with the priority 1 starts, and the other one waits

#### Scenario: A host with a new limit

- **GIVEN** a queue that an earlier host registered with the limit 1
- **WHEN** a host starts work in that queue with the limit 3
- **THEN** the limit of the queue is 3

#### Scenario: A start that ends a run

- **GIVEN** a caller of `launchWith` that names an ended run
- **WHEN** the transaction commits
- **THEN** the workflow of the start and the workflow `end:{runId}` of the ended run exist
- **AND** when the caller refuses its rows, neither of them exists
