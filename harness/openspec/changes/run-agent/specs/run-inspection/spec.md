# Spec Delta

## Purpose

Give a thin, deterministic read of the runs of an analysis: which runs ran, which run agent owns each run, and where the outputs are. A question of why goes to the run agent.

## RENAMED Requirements

- FROM: `### Requirement: Targeted inspection exposes readiness as a top-level state`
- TO: `### Requirement: Targeted inspection gives the run, its run agent, and its output locations`

## MODIFIED Requirements

### Requirement: Targeted inspection gives the run, its run agent, and its output locations

`inspect_run` targeted mode SHALL return `not_found`, or the run with these fields: the run id, the handle of its run agent, the plan id, the status, the start and end times, and the step counts. It SHALL give each step with its status and the location of its output. It SHALL give the path of the summary of each step that submitted one. It SHALL give the path of the synthesis only when the synthesis outcome is `produced`. It SHALL NOT give the diagnostic fields of a step, the details of a pause, or prose about readiness.

The conversation agent and the report-session agent SHALL hold `inspect_run`. A sandbox agent and the run agent SHALL NOT hold it.

#### Scenario: Running run is unmistakably in progress

- **GIVEN** a run row with `status: "running"`
- **WHEN** it is inspected by id
- **THEN** the result carries the status `running`, the handle `run-3f9a1c2e`, and the output location of each started step
- **AND** it carries no synthesis path

#### Scenario: Suspended run returns immediately

- **GIVEN** a `running` run whose step waits in `paused`
- **WHEN** it is inspected by id
- **THEN** the result carries the status `running` at once, and it carries no detail of the pause

#### Scenario: Terminal run exposes only paths that can exist

- **GIVEN** a terminal run with completed and unstarted steps and a recorded synthesis outcome
- **WHEN** it is inspected by id
- **THEN** it gives a summary path only for each step that submitted a summary
- **AND** it gives a synthesis path only when the synthesis outcome is `produced`

#### Scenario: Missing run is a normal state

- **WHEN** the requested run does not exist in the current analysis
- **THEN** the tool returns `not_found` on the success channel

### Requirement: Run listing gives the running runs before the terminal runs

`inspect_run` list mode SHALL order runs deterministically as running newest-first, then terminal runs newest-first. A run with a paused step is a running run. The ordering SHALL be applied before pagination. Each row SHALL carry the run id, the handle of its run agent, the plan id, the status, the start and end times, and the step counts. List mode SHALL accept optional `page` and `pageSize`, defaulting to page 1 and 50 rows, with `pageSize` limited to 100. It SHALL return `runs`, `total`, `page`, `pageSize`, and `hasMore`.

#### Scenario: Old running run precedes newer completed runs

- **GIVEN** a running run started before more than one completed run
- **WHEN** `inspect_run` is called without a `runId`
- **THEN** the running run appears before every completed run in the result

#### Scenario: A paused run comes with the running runs

- **GIVEN** an analysis has a running run, a run with a paused step, and completed runs
- **WHEN** the first list page is inspected
- **THEN** the two running rows appear first, and the completed rows come after them
- **AND** rows within each group are ordered by `startedAt` descending

#### Scenario: A capped list discloses omitted history

- **GIVEN** more runs exist than fit on the requested page
- **WHEN** `inspect_run` returns that page
- **THEN** `total` reports the full matching count
- **AND** `hasMore` is true
- **AND** the caller can request the next page

#### Scenario: List-only pagination inputs are rejected in targeted mode

- **WHEN** `inspect_run` receives `runId` together with `page` or `pageSize`
- **THEN** input validation fails with a model-correctable error
