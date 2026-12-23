## ADDED Requirements

### Requirement: The row of the run keeps the time of the approval

The launch of an approval MUST write the time of the approval to the row of the run, in the transaction that inserts the row. The time MUST be the instant of the `approve-plan` event. The person of the approval is the `user_id` of the row. A run that a tool call or a retry started MUST have no time. A versioned migration MUST add the value, and a row that the migration finds MUST keep none.

#### Scenario: An approval leaves its time on the run

- **WHEN** a host approves a plan and the launch starts the run
- **THEN** the row of the run holds the same instant as the `approvedAt` of the approval record

#### Scenario: A retry has no time of an approval

- **GIVEN** a failed run that an approval started
- **WHEN** a host retries it
- **THEN** the row of the new run holds no time of an approval
