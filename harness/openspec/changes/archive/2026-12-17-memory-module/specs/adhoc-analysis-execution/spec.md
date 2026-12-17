# adhoc-analysis-execution Specification Delta

## REMOVED Requirements

### Requirement: Ad hoc runs use the ordinary one-step lifecycle without synthesis
**Reason**: Ad hoc runs now produce a short run synthesis from the run agent so their findings fold into analysis memory consistently with plan runs.
**Migration**: Ad hoc runs set `synthesisEnabled = true` and `runMode = "adhoc"`, seed a synthesis row, and run the short-synthesis flow.

## ADDED Requirements

### Requirement: Ad hoc runs use the one-step lifecycle with a short run synthesis

An ad hoc launch MUST pass its internal plan through `executeAnalysis` with `synthesisEnabled = true` and `runMode = "adhoc"`, using the normal authorization, billing, sandbox lease, step summary, metadata, artifact registration, and run-ledger paths. When the step completes with a summary, the run agent MUST submit a short synthesis (`synthesis.json`, themes optional) and `executeAnalysis` MUST fold it into analysis memory through `MemoryPort.write`.

#### Scenario: Scalar computation remains reproducible

- **WHEN** an ad hoc step computes one numeric answer successfully
- **THEN** its writable step directory contains the script and result artifact
- **AND** the step summary, short run synthesis, and run inspection expose the answer

#### Scenario: Ad hoc run produces a short synthesis and folds it into memory

- **WHEN** an ad hoc run's step completes with a summary
- **THEN** the workflow sets `synthesisEnabled = true`, seeds the synthesis ledger row, prompts the run agent for a short synthesis, persists `synthesis.json`, and folds the synthesis into analysis memory

#### Scenario: The ad hoc step acquires its own sandbox

- **WHEN** the agent of an ad hoc step calls `acquire_sandbox`
- **THEN** the lease of the step waits in the same queue as the lease of a planned step
