## MODIFIED Requirements

### Requirement: A failed run agent ends the run

No wait of the run or of a step MUST depend on a run agent that failed. When a turn of the run agent ends failed, because it threw or its model calls failed after their retries, the run MUST cancel the steps that run, end each open step `ask` with an error result, and record the synthesis outcome `failed`. When the turn failed before the end of the steps, the run MUST end `failed` and put `run.failed` into the subscribed threads. When the turn failed after the end of the steps, the run MUST keep its compute-derived status (see the `workflow-failure-lifecycle` capability). A failure that pauses the turn MUST NOT end the run.

#### Scenario: The run agent fails during the run

- **GIVEN** a run with a step that asks and a step that runs
- **WHEN** the turn of the run agent that takes the ask fails after the retries of its model calls
- **THEN** the ask ends with an error result, the running step is canceled, and the run ends `failed`
- **AND** the launching thread holds one `run.failed` item

#### Scenario: The synthesis turn fails

- **GIVEN** a run whose steps ended
- **WHEN** the synthesis turn of the run agent throws
- **THEN** the run records the synthesis outcome `failed`, and the run keeps the status that its steps give

#### Scenario: A paused turn does not end the run

- **GIVEN** a turn of the run agent whose model provider is out of service
- **WHEN** the turn pauses after the retries
- **THEN** the run stays `running`, and it ends only if the turn ends failed

#### Scenario: An ask with no fallback is not a failure

- **GIVEN** a run agent that asks with no fallback
- **WHEN** no person answers for a week
- **THEN** the run still waits, and it does not end `failed`
