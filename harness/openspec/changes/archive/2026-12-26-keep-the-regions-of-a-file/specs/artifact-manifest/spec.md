## MODIFIED Requirements

### Requirement: Optional external sync tracking

The items of a step SHALL track external sync state via `artifact_id` (set after
external registration, applied in batch by `setArtifactIds`) and `file_id` (the key of the file, from
`recordStoredFiles` or from the listed file of the stored copy). A
registry realization with no external system (the OSS noop) MAY leave both null
because the bytes already live in the local workspace tree. `queryUnsyncedStepArtifacts(pool, resourceId, runId,
stepId)` SHALL return the `step_output` and `step_summary` rows of the step where
`artifact_id IS NOT NULL AND file_id IS NULL`, ordered by `created_at`.

#### Scenario: Query step artifacts awaiting byte sync

- **WHEN** `queryUnsyncedStepArtifacts(pool, resourceId, runId, stepId)` is called
- **THEN** it returns rows with `artifact_id IS NOT NULL AND file_id IS NULL AND role IN ('step_output', 'step_summary')`, ordered by `created_at`

#### Scenario: External sync lifecycle

- **WHEN** an artifact is first upserted
- **THEN** `artifact_id` and `file_id` are both NULL
- **WHEN** external registration succeeds
- **THEN** `artifact_id` is set via `setArtifactIds`
- **WHEN** a host names the key of the stored copy, or a look lists that copy with a key
- **THEN** `file_id` is that key
