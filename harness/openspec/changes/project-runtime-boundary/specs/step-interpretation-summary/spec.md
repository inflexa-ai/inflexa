# Spec Delta

## MODIFIED Requirements

### Requirement: The summary is vector-indexed as type "summary"

When a non-empty summary exists, `vectorIndexStepOutputs` SHALL write it as a row
of the file index of the project, owned by the analysis, with the type `summary`,
the run, the step, the step title, and the entry
`runs/{runId}/{stepId}/summary.md`. The markdown SHALL be the description of the
row, and the embedded text SHALL be composed from the columns of the row (see the
`project-file-index` spec). Indexing SHALL be best-effort — any failure is logged
and swallowed without failing the step.

#### Scenario: Summary embedded with type summary

- **WHEN** indexing runs for a step with a non-empty summary
- **THEN** the row has the type `summary`, the run, the step, and the summary path, and its embedded text holds the markdown

#### Scenario: Indexing failure is swallowed

- **WHEN** embedding or upsert throws
- **THEN** the error is logged and the step still completes
