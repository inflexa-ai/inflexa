# Spec Delta

## ADDED Requirements

### Requirement: Each reader takes a reused step from the run that ran it

Each reader of a summary, an artifact, or the methods of a step MUST resolve the run of the step as the own value `reusedStepRunById[stepId]`, else `runId`: the seed of a downstream step, the steps-ended item of the run agent, and the synthesis inputs. `readRunMethods` and `inspect_run` MUST read the reuse from `cortex_step_executions.reused_from_run_id`. A reused step MUST emit no `step_completed` provenance event in the new run.

#### Scenario: The synthesis checks accept a reused summary

- **GIVEN** a retry run `r-2` that reuses `s1` from `r-1`
- **WHEN** the run agent submits a synthesis that cites `s1`
- **THEN** the synthesis inputs hold the summary of `s1` from `runs/r-1/s1/`
- **AND** the known files hold the files of `(r-1, s1)` and of `r-2`, and no other file of `r-1`

#### Scenario: The run agent gets the path of each reused summary

- **GIVEN** a retry run `r-2` that reuses `s1` from `r-1`
- **WHEN** the steps of `r-2` end
- **THEN** the steps-ended item of the run agent names `s1` with the path of its summary in `runs/r-1/s1/`

#### Scenario: A fresh step wrote no file

- **GIVEN** a retry run whose reused step wrote files and whose fresh steps wrote none
- **WHEN** the run agent submits a synthesis that cites a file of neither one
- **THEN** the check refuses the cited file, because the known files hold those of the reused step

#### Scenario: A reused step needs no executor

- **GIVEN** a partial run whose completed step names an agent that is no longer an executor
- **WHEN** a person calls `retryRun`
- **THEN** the launch resolves the executors, the templates, and the packages of the unfinished steps only, and the retry starts

## MODIFIED Requirements

### Requirement: A replay of an attempt matches its run

The harness MUST compare the analysis, the person, and the source run of the request with the run that has the attempt id. When the request names a thread and the run has one, the two MUST be equal. A mismatch MUST give `retry_attempt_conflict` with no information about the run. The host MUST check the execute access before each retry request.

#### Scenario: An attempt id is replayed with different inputs

- **GIVEN** a retry that started a run
- **WHEN** a request repeats the id with a different analysis, person, source run, or thread
- **THEN** it gets `retry_attempt_conflict`, and it starts no work

#### Scenario: A replay moves no analysis

- **GIVEN** a retry that started a run, and an analysis that later moved to another project
- **WHEN** the caller repeats the request with the earlier project
- **THEN** it gets the run, and the analysis stays in its project

## REMOVED Requirements

### Requirement: The run reads a reused step from the run that ran it
**Reason**: The check of the cited files is on for each run, because each file of a step has an item.
**Migration**: See the requirement "Each reader takes a reused step from the run that ran it".
