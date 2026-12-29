## ADDED Requirements

### Requirement: The log has the approval and the start of a run

The launch of an approved plan MUST keep the approval in the transaction that starts the run. No other code keeps it. A run MUST keep its start before its first step starts, and it MUST wait until the store has it. The start names the ids of the source folders that the run can see. When the host cannot give them, or gives no answer in 30 seconds, the start MUST say that they are unknown, and the run MUST go on.

#### Scenario: A person approves a plan

- **WHEN** a person approves a plan, and the run starts
- **THEN** the log has one approval with the person and the time of the approval, and one start of the run with the ids of its source folders

#### Scenario: A launch with no approval

- **WHEN** an agent starts a run with no approval of a person
- **THEN** the log has the start of the run and no approval

#### Scenario: A launch that starts nothing

- **WHEN** the transaction of a launch rolls back
- **THEN** the store has no approval

#### Scenario: The host does not give the folders

- **WHEN** the host refuses the question for the folders, or it gives no answer in 30 seconds
- **THEN** the start says that the folders are unknown, and the first step starts

#### Scenario: The database is away at the start

- **WHEN** the database does not keep the start of the run
- **THEN** no step starts before the database keeps it

#### Scenario: A summary that no log takes

- **WHEN** the summary of the plan is not well-formed Unicode
- **THEN** the log has a gap for the start of the run, and the run goes on to its end

### Requirement: The writer that ends a run keeps its end

The body of a run, the run canceler, and the launch of a retry can each end the row of a run, and one of them wins. The launch of a retry ends the paused run that it continues. The writer whose write ended the row MUST end the open steps and keep the facts of the end in the transaction of that write. No other code keeps the end of a run, thus the log has an end only when the row has it. A writer whose write is refused MUST keep nothing. If the facts cannot be kept, the row MUST NOT end, and a launch MUST start nothing.

The facts of an end are the start of the run, the end of each started step, the reason that the log does not hold each read of the step, and the end of the run. They MUST come from the rows of the run and of its steps. The end names its writer. When the body kept the start before, the first one stays. When no parse accepts the row of a step, the row of the run MUST end, the log MUST get the start and the end of the run with no end of a step, and the diagnostics MUST have one record of the level error.

A step has an end only when the run started it. The synthesis, a step that the run took from an earlier run, a skipped step, and a step that never started MUST have none. A blocked step is `failed`.

When a step has no last write of its own, the writer that ends the run gives its end. In a run that ends by itself, or whose body failed, a step that the body saw as failed is `failed`. A step that the end of the run cut is `canceled`.

#### Scenario: A run ends by itself

- **GIVEN** a run with a completed step, a blocked step, a step that never started, and a reused step
- **WHEN** the run ends
- **THEN** the log has the end of the first two steps, `completed` and `failed`, and one end of the run from its body
- **AND** it has no end of the synthesis and of the other two steps

#### Scenario: The body of a run fails

- **GIVEN** a run with a step that died before its last write, and a step that still runs
- **WHEN** the body of the run throws
- **THEN** the log has the end `failed` of the first step, the end `canceled` of the second one, and one end of the run from its body

#### Scenario: A person cancels a run

- **WHEN** a person cancels a run while a step runs
- **THEN** the log has the end `canceled` of the step, and one end `canceled` of the run from outside

#### Scenario: A cancel and the end of the body at one time

- **WHEN** the body and a cancel end the run at the same time
- **THEN** the log has one end of the run, and its status is the one of the row

#### Scenario: The facts are not kept

- **WHEN** the store cannot keep the facts of the end, and a later try can pass
- **THEN** the row of the run stays `running`

#### Scenario: A cancel before the start

- **WHEN** a person cancels a run before its body starts
- **THEN** the log has the start of the run, with unknown folders, and its end

#### Scenario: A run that names no person

- **GIVEN** a run whose row has no person
- **WHEN** a person cancels it
- **THEN** the log has a gap for the start of the run with the reason `no-person`, and the end of the run

#### Scenario: An approval that names no person

- **WHEN** the approval of a run has an empty user id
- **THEN** the log has a gap for the approval with the reason `no-person`

#### Scenario: A step row cannot be read

- **GIVEN** a run with a step row that no parse accepts
- **WHEN** the run ends
- **THEN** the row of the run ends, the log has the start and the end of the run and no end of a step, and the diagnostics have one error

#### Scenario: The launch ends the paused run

- **WHEN** a person retries a paused run
- **THEN** after the commit of the launch, the log has the end of each started step of the paused run and one end `canceled` of the paused run from outside
- **AND** no open step of the paused run is left

#### Scenario: The facts of the paused run are refused

- **GIVEN** a paused run, and a store that refuses the facts one time
- **WHEN** a person retries the run
- **THEN** no new run starts, and the paused run stays paused with its steps as they were
- **AND** a second retry ends the paused run and starts the new one

### Requirement: The body waits for the database at its end

While the transaction that ends a run fails with an error that a later try is known to pass, the body MUST do it again, with no limit of the tries. Each other error MUST have 5 tries in total, because a database can also refuse a try for a moment with an error that no rule knows. A cancel of the run MUST end the wait, and so MUST a stop of the harness. After the fifth of the other errors, the body MUST keep no end of the run, because the row says `running`. The canceler that later ends the row MUST keep the end as one from outside, with the status that it writes.

#### Scenario: The database is away at the end

- **GIVEN** a run whose body is at its end, and a database that refuses the transaction for longer than some tries
- **WHEN** the database answers again
- **THEN** the row ends, and the log has the end of each started step and one end of the run from its body
- **AND** the outcome of each step is counted one time

#### Scenario: An unknown error at the end

- **GIVEN** a run whose body is at its end, and a database that refuses one login of its status write with a code that no rule knows
- **WHEN** the database takes the next login
- **THEN** the row ends, and the log has the end of each started step and one end of the run from its body

#### Scenario: A cancel while the body waits for the database

- **GIVEN** a body that waits for the database at its end
- **WHEN** a person cancels the run through a database that answers
- **THEN** the row is `canceled`, and the log has one end of the run, from outside
- **AND** the body does no act of the run end and keeps nothing after it

#### Scenario: A cancel after a failed write

- **GIVEN** a run whose status write the database refused for good, thus the log has its start and no end
- **WHEN** a person cancels the run
- **THEN** the row has the status that the body recorded, and the log has the end of each started step and one end of the run from outside, with that status

### Requirement: A stop of the harness loses no fact of a run

When the harness stops while the body of a run waits for the store, the workflow of the run MUST stay open, and the next process MUST continue it. The log then has each fact one time. A host with no log MUST NOT get a question for the folders from the start of a run, and no fact is stored.

#### Scenario: The harness stops while the store is away

- **GIVEN** a run whose body waits for the store
- **WHEN** the process stops, and a new process starts with a store that answers
- **THEN** the run goes on to its end, and the log of the host has one entry for the start and one for the end of the run

#### Scenario: A host with no log runs a plan

- **WHEN** a host with no log runs a plan to its end
- **THEN** no fact is stored, and the durable operations of the run are the same as with a log
