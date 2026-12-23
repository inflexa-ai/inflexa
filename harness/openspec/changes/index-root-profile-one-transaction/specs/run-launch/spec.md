# Spec Delta

## ADDED Requirements

### Requirement: The run launcher starts work only in a transaction

`RunLauncher` SHALL have one method, `launchWith`, which commits the rows of its caller and the enqueue of the workflow in one transaction. When the caller gives no input for the workflow, the rows SHALL commit and no workflow SHALL start, and the result SHALL say it. A start SHALL be able to name a queue with its limit, and a priority in that queue. The launcher SHALL write the limit that the caller gives. With no queue, the workflow SHALL go into the queue of the runs.

#### Scenario: Rows with no start

- **WHEN** a caller of `launchWith` writes a row and gives no input
- **THEN** the row is committed, no workflow exists under the id, and the result says that nothing started
