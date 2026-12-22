# Spec Delta

## ADDED Requirements

### Requirement: The summary is an item with its own role

The registration of a step MUST add the written summary to the artifacts of the step, with the role `summary`. The walk of the step directory MUST leave the summary out, because the host writes it after the walk. The file list of the step outputs MUST NOT hold the summary. A reader MUST find the summary of a step at `runs/{runId}/{stepId}/summary.md`. When that file is absent, the reader MUST read `runs/{runId}/{stepId}/output/summary.md`, because a step that ran before the work directory existed holds its summary there.

#### Scenario: A summary registers as a summary

- **WHEN** a step writes a non-empty summary
- **THEN** the item `runs/{runId}/{stepId}/summary.md` has the role `summary`

#### Scenario: A step of an earlier version

- **GIVEN** a completed step that holds only `runs/{runId}/{stepId}/output/summary.md`
- **WHEN** the synthesis reads the summaries of the run
- **THEN** it reads that file

### Requirement: The summary is a note that a search finds

When a non-empty summary exists, the pipeline SHALL write the markdown as the words of the note on the item of the summary, with an embedding of the composed text (see the `project-file-index` spec). A failure SHALL be logged and SHALL NOT fail the step.

#### Scenario: A summary is found by its meaning
- **WHEN** the pipeline ends for a step with a non-empty summary, and an agent searches for a finding of it
- **THEN** a hit gives the summary path, the type `summary`, the run, and the step

#### Scenario: A failed embedding keeps the summary
- **WHEN** the embedding fails
- **THEN** the note lands with no embedding, the failure goes to the log, and the step completes

## REMOVED Requirements

### Requirement: The summary registers under its own role
**Reason**: The item record changes what it states.
**Migration**: See the requirement "The summary is an item with its own role".

### Requirement: The summary is vector-indexed as type "summary"
**Reason**: The item record changes what it states.
**Migration**: See the requirement "The summary is a note that a search finds".
