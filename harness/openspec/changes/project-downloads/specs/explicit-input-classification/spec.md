## ADDED Requirements

### Requirement: classifyReadPath resolves its classification branches in order

`classifyReadPath(relativePath, ownStepId, ownRunId, dependsOn?)` SHALL return a discriminated outcome:
either an **admissible** classification carrying an `InputClassificationContext`, or an explicit
**not-admissible** outcome carrying the producing step's scraped `runId`/`stepId` for diagnostics. Both
fields SHALL be present on every refusal.

It SHALL resolve in order:

1. path under `data/` or `dataprofile/` → admissible `{ source: "input" }`
2. path under `runs/{ownRunId}/` whose first following segment equals `ownStepId` → admissible `{ source: "own", stepId: ownStepId, runId: ownRunId }`
3. path under `runs/{ownRunId}/` whose first following segment equals a `depStepId` in `dependsOn` → admissible `{ source: "artifact", stepId: depStepId, runId: ownRunId }`
4. any other path under `runs/{ownRunId}/` with a non-empty first segment → a same-run step this one did not declare → **not admissible**, carrying that segment and `ownRunId`
5. any other path under `runs/` → a prior run: extract the run and step ids from the path → admissible `{ source: "artifact", stepId, runId }`

Anything else SHALL classify as admissible `{ source: "input" }`.

Branches 2–4 SHALL compare the whole segment following `runs/{ownRunId}/`, not a `runs/{ownRunId}/{id}/`
prefix. A trailing separator is not guaranteed to be present — an `opendir` of a step directory is reported
by the capture layers as the bare name — so a prefix test sends every such directory read past its own
branch and onto the refusal, making a step refuse an edge to itself or to a dependency it did declare.
Segment equality also keeps a step id that merely prefixes another (`qc` against `qc2`) from borrowing its
verdict.

Branch 4 refuses because an undeclared sibling has no ordering guarantee relative to this step. Its
directory is mounted read-write in its own container and may be mid-write, or hold a scratch file that is
deleted before this step reconciles, so nothing observed there is a stable artifact this step can be said
to have consumed. Declaration is the available proof of stability: the scheduler admits a step only when
every `depends_on` entry has completed, and a completed step never writes into its tree again. The step id
extracted in branch 4 SHALL be used only to attribute the refusal in diagnostics — it feeds no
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

### Requirement: InputRef carries explicit source, step, run, and download

`InputRef` SHALL classify each read with a `source` of
`"input" | "project" | "artifact" | "own"` and explicit `stepId?`/`runId?`/`analysisId?`
fields (no overloaded `sourceId`):

- `input` reads: `stepId` and `runId` SHALL be absent (analysis inputs are analysis-level, not step-scoped).
- `project` reads of a staged project file: `stepId`, `runId`, `analysisId`, and `fileId` SHALL be absent. The path `/project/{indexRootId}/{path in index root}` names the file of the project: a consumer maps it to the path `{indexRootId}/{path in index root}` of the project files without a lookup, and a consumer that records PROV keeps the canonical path, thus two analyses that read one file record one entity. When the download ledger names the file with the hash that the step read, `download` MUST hold the source of the file. A read of a file that was downloaded during the step MUST keep its edge with the hash of the ledger, because a download never replaces a file.
- `artifact` reads of a step output: `stepId` and `runId` SHALL be the producing step's and run's ids — the current run for a declared dependency, an earlier run for a prior-run read.
- `artifact` reads of a step output of a sibling analysis: `analysisId` SHALL be the sibling, and `stepId` and `runId` SHALL be the producing step's and run's ids. `analysisId` SHALL be absent on each read of the own analysis.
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

#### Scenario: A downloaded file names its source

- **GIVEN** a file that analysis `A` downloaded from `https://ftp.ensembl.org/pub/x.fa.gz`
- **WHEN** step `de` of analysis `B` of the same project reads it
- **THEN** the InputRef has `source: "project"`, and `download` names that URL

#### Scenario: A step reads its own download

- **WHEN** step `de` downloads a file and then reads it
- **THEN** the InputRef has `source: "project"`, the hash of the download, and `download`

#### Scenario: A file that changed after its download names no source

- **GIVEN** a downloaded file that a person then edited, and that the host staged again
- **WHEN** step `de` reads it
- **THEN** the InputRef has `source: "project"` and no `download`

#### Scenario: A project file is a project input

- **WHEN** step `de` reads `/project/src1/raw/a.fastq`
- **THEN** the InputRef has `source: "project"`, the path `/project/src1/raw/a.fastq`, and no `stepId`, `runId`, or `analysisId`

#### Scenario: A sibling output names its analysis

- **WHEN** step `de` of analysis `A` reads `/B/runs/r1/qc/work/output/qc.csv`
- **THEN** the InputRef has `source: "artifact"`, `analysisId: "B"`, `runId: "r1"`, `stepId: "qc"`

## REMOVED Requirements

### Requirement: classifyReadPath resolves six classification branches in order

**Reason**: "classifyReadPath resolves its classification branches in order" replaces it. `imports/` is gone.
**Migration**: None.

### Requirement: InputRef carries explicit source, stepId, and runId

**Reason**: "InputRef carries explicit source, step, run, and download" replaces it. A download is a project input, and `imports/` is gone.
**Migration**: None.
