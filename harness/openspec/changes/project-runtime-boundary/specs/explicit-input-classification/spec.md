# Spec Delta

## MODIFIED Requirements

### Requirement: InputRef carries explicit source, stepId, and runId

`InputRef` SHALL classify each read with a `source` of
`"input" | "project" | "artifact" | "own"` and explicit `stepId?`/`runId?`/`analysisId?`
fields (no overloaded `sourceId`):

- `input` reads: `stepId` and `runId` SHALL be absent (analysis inputs are analysis-level, not step-scoped).
- `project` reads of a staged project file: `stepId`, `runId`, `analysisId`, and `fileId` SHALL be absent. The path `/project/{sourceId}/{path in source}` names the file of the project: a consumer maps it to the path `{sourceId}/{path in source}` of the project files without a lookup, and a consumer that records PROV keeps the canonical path, thus two analyses that read one file record one entity.
- `artifact` reads of a step output: `stepId` and `runId` SHALL be the producing step's and run's ids — the current run for a declared dependency, an earlier run for a prior-run read.
- `artifact` reads of a step output of a sibling analysis: `analysisId` SHALL be the sibling, and `stepId` and `runId` SHALL be the producing step's and run's ids. `analysisId` SHALL be absent on each read of the own analysis.
- `artifact` reads under `imports/`: `stepId` and `runId` MUST be absent. The clone session event of the file records its source.
- `own` reads: `stepId` and `runId` SHALL be the current step's and run's ids.

#### Scenario: Upstream input carries the producer step and current run

- **WHEN** step `de` in run `run-002` reads `runs/run-002/qc/output/qc.csv` and `qc` is in `dependsOn`
- **THEN** the InputRef has `source: "artifact"`, `stepId: "qc"`, `runId: "run-002"`

#### Scenario: Data input has no step or run

- **WHEN** step `de` reads `data/inputs/Lab/counts.csv`
- **THEN** the InputRef has `source: "input"`, `stepId: undefined`, `runId: undefined`

#### Scenario: Prior-run input carries the prior step and run

- **WHEN** step `de` in run `run-002` reads `runs/run-001/de/output/prior.csv`
- **THEN** the InputRef has `source: "artifact"`, `stepId: "de"`, `runId: "run-001"`

#### Scenario: A cloned file has no step or run

- **WHEN** step `de` reads `imports/github/acme/pipelines@0a1b2c/rnaseq/de.R`
- **THEN** the InputRef has `source: "artifact"`, `stepId: undefined`, `runId: undefined`

#### Scenario: A project file is a project input

- **WHEN** step `de` reads `/project/src1/raw/a.fastq`
- **THEN** the InputRef has `source: "project"`, the path `/project/src1/raw/a.fastq`, and no `stepId`, `runId`, or `analysisId`

#### Scenario: A sibling output names its analysis

- **WHEN** step `de` of analysis `A` reads `/B/runs/r1/qc/work/output/qc.csv`
- **THEN** the InputRef has `source: "artifact"`, `analysisId: "B"`, `runId: "r1"`, `stepId: "qc"`

## ADDED Requirements

### Requirement: A read outside the own tree is classified by its root

A read under `/project/{sourceId}/` SHALL classify as `project`. A read under `runs/{runId}/{stepId}/` of a sibling that the view names SHALL classify as `artifact` with the sibling, the run, and the step. Each other read under the root of such a sibling SHALL classify as `artifact` with the sibling only. Each other read outside the own tree SHALL give no input edge.

#### Scenario: A read under an unknown root gives no edge

- **WHEN** a script of a step reads `/tmp/scratch.csv`
- **THEN** the step records no input edge for that path

#### Scenario: A sibling read outside its runs is an artifact of the sibling

- **WHEN** step `de` of analysis `A` reads `/B/conversation-sessions/t1/table.csv`
- **THEN** the InputRef has `source: "artifact"`, `analysisId: "B"`, and no `stepId` and no `runId`
