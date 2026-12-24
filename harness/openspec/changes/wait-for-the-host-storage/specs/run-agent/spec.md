## MODIFIED Requirements

### Requirement: The run workflow reports the step events to the run agent

The run workflow MUST put these items into the inbox of the run agent, each in a step keyed by the run and the step:

- `step.submitted` when a step submits its summary, with no wake and the coalesce key `run:<runId>:submitted`. A step with files that are not stored has a coalesce key of its own, and it gets this item also with no summary (see the artifact-manifest spec)
- `step.reported` when a step reports a blocker, with the wake flag
- `step.failed` when a step fails, with the wake flag
- `run.steps.ended` when no step runs and none can start, with the wake flag. It names the files that are not stored of each step that the run reused, because no other item came for that step

#### Scenario: A submit does not wake the run agent

- **GIVEN** a run agent with no turn
- **WHEN** two steps with no file that is not stored submit their summaries
- **THEN** the inbox of the run agent holds one coalesced `step.submitted` item with the count 2, and no turn starts
- **AND** the next turn of the run agent takes the item

#### Scenario: A replay puts no second item

- **GIVEN** a run whose step put `step.reported` and then crashed
- **WHEN** the run recovers
- **THEN** the inbox of the run agent holds one `step.reported` item of that step
