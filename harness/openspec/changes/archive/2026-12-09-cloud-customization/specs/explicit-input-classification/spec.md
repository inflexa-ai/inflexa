# Spec Delta

## MODIFIED Requirements

### Requirement: InputRef carries explicit source, stepId, and runId

`InputRef` SHALL classify each read with a `source` of
`"input" | "artifact" | "own"` and explicit `stepId?`/`runId?`
fields (no overloaded `sourceId`):

- `input` reads: `stepId` and `runId` SHALL be absent (analysis inputs are analysis-level, not step-scoped).
- `artifact` reads of a step output: `stepId` and `runId` SHALL be the producing step's and run's ids — the current run for a declared dependency, an earlier run for a prior-run read.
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

### Requirement: classifyReadPath resolves six classification branches in order

`classifyReadPath(relativePath, ownStepId, ownRunId, dependsOn?)` SHALL return a discriminated outcome:
either an **admissible** classification carrying an `InputClassificationContext`, or an explicit
**not-admissible** outcome carrying the producing step's scraped `runId`/`stepId` for diagnostics. Both
fields SHALL be present on every refusal.

It SHALL resolve in order:

1. path under `data/` or `dataprofile/` → admissible `{ source: "input" }`
2. path under `imports/` → admissible `{ source: "artifact" }`, with no `stepId` and no `runId`
3. path under `runs/{ownRunId}/` whose first following segment equals `ownStepId` → admissible `{ source: "own", stepId: ownStepId, runId: ownRunId }`
4. path under `runs/{ownRunId}/` whose first following segment equals a `depStepId` in `dependsOn` → admissible `{ source: "artifact", stepId: depStepId, runId: ownRunId }`
5. any other path under `runs/{ownRunId}/` with a non-empty first segment → a same-run step this one did not declare → **not admissible**, carrying that segment and `ownRunId`
6. any other path under `runs/` → a prior run: extract the run and step ids from the path → admissible `{ source: "artifact", stepId, runId }`

Anything else SHALL classify as admissible `{ source: "input" }`.

Branches 3–5 SHALL compare the whole segment following `runs/{ownRunId}/`, not a `runs/{ownRunId}/{id}/`
prefix. A trailing separator is not guaranteed to be present — an `opendir` of a step directory is reported
by the capture layers as the bare name — so a prefix test sends every such directory read past its own
branch and onto the refusal, making a step refuse an edge to itself or to a dependency it did declare.
Segment equality also keeps a step id that merely prefixes another (`qc` against `qc2`) from borrowing its
verdict.

Branch 5 refuses because an undeclared sibling has no ordering guarantee relative to this step. Its
directory is mounted read-write in its own container and may be mid-write, or hold a scratch file that is
deleted before this step reconciles, so nothing observed there is a stable artifact this step can be said
to have consumed. Declaration is the available proof of stability: the scheduler admits a step only when
every `depends_on` entry has completed, and a completed step never writes into its tree again. The step id
extracted in branch 5 SHALL be used only to attribute the refusal in diagnostics — it feeds no
classification. That attribution is exact for a path descending into a subtree and a best guess for a bare
name, which the run directory also admits for its own run-scoped files (`runs/{runId}/synthesis.json`):
those are indistinguishable from a step directory by path alone, and refused either way.

An absent or empty `dependsOn` SHALL therefore refuse every same-run sibling read. Absence of the
declaration is not evidence of stability, and admitting on absence is how an unstable read becomes an
attested edge.

#### Scenario: Own-artifact read classified as artifacts

- **GIVEN** step `de` in run `run-002`
- **WHEN** classifying `runs/run-002/de/output/results.csv`
- **THEN** the result is admissible with `{ source: "own", stepId: "de", runId: "run-002" }`

#### Scenario: dependsOn read classified as artifact

- **GIVEN** step `de` in run `run-002` with `dependsOn: ["qc"]`
- **WHEN** classifying `runs/run-002/qc/output/qc.csv`
- **THEN** the result is admissible with `{ source: "artifact", stepId: "qc", runId: "run-002" }`

#### Scenario: Same-run sibling outside dependsOn is not admissible

- **GIVEN** step `de` in run `run-002` with `dependsOn: ["qc"]`
- **WHEN** classifying `runs/run-002/norm/output/norm.csv` where `norm` is not in `dependsOn`
- **THEN** the result is not admissible, and no `artifact` classification is produced

#### Scenario: Refusal carries the producing step it names

- **GIVEN** step `de` in run `run-002` with `dependsOn: ["qc"]`
- **WHEN** classifying `runs/run-002/norm/output/norm.csv`
- **THEN** the not-admissible outcome carries `refStepId: "norm"` and `refRunId: "run-002"`

#### Scenario: Absent dependsOn refuses every same-run sibling

- **GIVEN** step `de` in run `run-002` classified with no `dependsOn` argument
- **WHEN** classifying `runs/run-002/qc/output/qc.csv`
- **THEN** the result is not admissible — absence of the declaration fails closed rather than admitting

#### Scenario: A bare step directory reaches the same verdict as a file beneath it

- **GIVEN** step `de` in run `run-002` with `dependsOn: ["qc"]`
- **WHEN** classifying the directory names `runs/run-002/de`, `runs/run-002/qc`, and `runs/run-002/norm`
- **THEN** they resolve to `own`, `artifact`, and not-admissible respectively — the same verdicts their contained files receive

#### Scenario: A step id that only prefixes a declared one is not admitted

- **GIVEN** step `de` in run `run-002` with `dependsOn: ["qc"]`
- **WHEN** classifying `runs/run-002/qc2/output/x.csv`
- **THEN** the result is not admissible with `refStepId: "qc2"` — `qc2` is a distinct step, not the declared `qc`

#### Scenario: Prior-run read classified via path extraction

- **GIVEN** step `de` in run `run-002`
- **WHEN** classifying `runs/run-001/de/output/prior.csv`
- **THEN** the result is admissible with `{ source: "artifact", stepId: "de", runId: "run-001" }`

#### Scenario: A read under imports is an artifact

- **GIVEN** step `de` in run `run-002`
- **WHEN** classifying `imports/github/acme/pipelines@0a1b2c/rnaseq/de.R`
- **THEN** the result is admissible with `{ source: "artifact" }` and no step id or run id

## RENAMED Requirements

- FROM: `### Requirement: classifyReadPath resolves five classification branches in order`
- TO: `### Requirement: classifyReadPath resolves six classification branches in order`
