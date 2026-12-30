## MODIFIED Requirements

### Requirement: Each exec frame is threaded into the step-scoped collector

The sandbox-step body SHALL construct one `ProvenanceCollector` per step, seeded with the step's `stepId`,
`runId`, and `dependsOn`. The `dependsOn` seeding is load-bearing, not informational: classification admits
a same-run sibling edge only on declaration, so a collector seeded without it refuses every same-run read
including legitimate declared dependencies.

`dependsOn` SHALL reach the step body through its durable workflow input. The field SHALL be optional, and
its absence SHALL be treated as an empty declaration list — a workflow recovered under an input shape that
predates the field under-captures every same-run cross-step edge, declared dependencies included, rather
than admitting unstable ones.

The parent SHALL project the field from its keyed plan snapshot (`planStepById`) when building each child's
input, and SHALL throw when the step is absent from it rather than defaulting to an empty list. An empty
list is indistinguishable from a step that genuinely declared nothing, so a silent default would delete
every same-run edge the step was entitled to while leaving no record that it did.

Each `execute_command` call SHALL carry the argv, the exit code, the duration, and the `provenance` frame
of its exec as its call record (see the harness-tools spec). The call record SHALL also carry the
`scriptPath` of the exec: the first script token of the argv, resolved against the cwd of the exec. The path
is relative to the analysis root, and it is absolute for a script outside the analysis mount, the same as the
path of a read. A one-element argv is a shell line, thus its words are the tokens. An argv with no script
token gives no `scriptPath`. The act of the command SHALL have the `scriptPath` of the call record. The
record of the command SHALL have it only for a script of the analysis. The collector SHALL
record that path as it is, and SHALL NOT infer a script from the argv. A relative argv token names no file
without the cwd of the exec, thus a consumer that reads a recorded token can only guess the location. The `foldCallRecord` of the tool SHALL feed
the frame into the collector through `feedExecFrame` (`src/provenance/exec-frame.ts`). The loop runs the
fold after the round, in call order, on the first run and on each replay. Thus a recovered step rebuilds
its collector from the cached records. A failure of the fold SHALL NOT fail the exec.
`feedExecFrame` SHALL strip the `/{resourceId}/` mount prefix from each frame path — collapsing separators
doubled at the boundary so an in-mount name lands on its canonical relative form — classify every read via
`classifyReadPath(relativePath, stepId, runId, dependsOn)`, call `trackInputAccess` for each read that
classification admits, and call `recordCommandExecution` once per exec with that exec's own admitted reads
scoped to its outputs and with the `scriptPath` of a script of the analysis. A read that classification refuses SHALL be dropped and SHALL NOT be tracked. The
refusal SHALL be logged once per distinct path per step: a refusal reports one fact — a lineage edge that
will not exist — and that fact does not change when the same file is read again, while reads dedup within a
frame but not across the many execs a step issues, so an undeduped narration is a steady stream that trains
a reader to filter away the signal. A frame path that does not lie under the mount SHALL ride onto its `InputRef` verbatim, never with
the mount root prepended: reconcile drops both a foreign path and a missing in-tree one, but only the
verbatim name says which of the two happened, and the drop record is the only account a reader gets of a
hook-filter leak. Read hashes SHALL be left unset at track time and filled from disk by
`attestInputs` before registration. When the frame is absent or `disabled`, `feedExecFrame`
SHALL record the command with no inputs and no writes rather than throw. A `disabled` frame SHALL
additionally be logged: it means the sandbox tracker never started, so the record is empty rather than
complete, and nothing downstream distinguishes the two. Left unlogged, a total capture failure is
indistinguishable from a command that touched no files.

#### Scenario: Command reading an input and writing an output produces a lineage edge

- **GIVEN** an `execute_command` whose argv is `["python3", "scripts/tmm.py"]`, whose cwd is `/{rid}/runs/{run}/{step}/work`, and whose `ExecResult.provenance` reads `/{rid}/data/inputs/Lab/counts.csv` and writes `/{rid}/runs/{run}/{step}/work/output/tmm.csv`
- **WHEN** the tool feeds the frame via `feedExecFrame`
- **THEN** `getRecords()` contains a record for `work/output/tmm.csv` with `producer.type: "command"`, `scriptPath: "runs/{run}/{step}/work/scripts/tmm.py"`, and an input with `source: "input"` for `data/inputs/Lab/counts.csv`

#### Scenario: The script path is relative to the analysis root

- **GIVEN** an `execute_command` whose argv is `["Rscript", "../scripts/qc.R"]` and whose cwd is `/{rid}/runs/{run}/{step}/work/output`
- **WHEN** the loop folds the call record
- **THEN** the record of each output carries `scriptPath: "runs/{run}/{step}/work/scripts/qc.R"`

#### Scenario: No script gives a null script path

- **GIVEN** an `execute_command` whose argv names no script token, or names a script outside the analysis mount
- **WHEN** the loop folds the call record
- **THEN** the record of each output carries `scriptPath: null`, and the collector does not infer a script from the argv

#### Scenario: A script outside the analysis is in the act only

- **GIVEN** an `execute_command` whose argv is `["Rscript", "/project/{indexRootId}/de.R"]`
- **WHEN** the loop folds the call record
- **THEN** the act of the command has `scriptPath: "/project/{indexRootId}/de.R"`, and the record of each output carries `scriptPath: null`

#### Scenario: Upstream read is classified by step metadata

- **GIVEN** step `de` in run `run-002` with `dependsOn: ["qc"]` and an exec whose frame reads `/{rid}/runs/run-002/qc/output/qc.csv`
- **WHEN** the read is classified and tracked
- **THEN** the resulting `InputRef` has `source: "artifact"`, `stepId: "qc"`, `runId: "run-002"`

#### Scenario: The collector is seeded with the step's declared dependencies

- **GIVEN** a step whose durable workflow input declares `dependsOn: ["qc"]`
- **WHEN** the sandbox-step body constructs its `ProvenanceCollector`
- **THEN** the collector's `dependsOn` is `["qc"]`, and a frame read of `runs/{runId}/qc/output/qc.csv` produces an `artifact` edge

#### Scenario: A workflow input without dependsOn fails closed

- **GIVEN** a workflow recovered under an input shape that carries no `dependsOn`
- **WHEN** an exec frame reports a read of any same-run sibling's directory
- **THEN** the collector treats the declaration list as empty, the read is refused, and no edge is registered

#### Scenario: A concurrent sibling's scratch file never becomes an attestation target

- **GIVEN** step `T2S2`, whose `dependsOn` does not contain `T5S1`, and an exec frame reporting a read of `/{rid}/runs/{runId}/T5S1/output/_ct_for_r_BRAF.csv`
- **WHEN** the tool feeds the frame via `feedExecFrame`
- **THEN** no `InputRef` is tracked for that path, so `attestInputs` has nothing to attest and the step's lineage never asserted an edge over a sibling that was still writing

#### Scenario: A read outside the mount keeps its own name

- **GIVEN** an exec whose frame reports a read of `/etc/passwd` — naming nothing under the mount, a path the hooks should have filtered
- **WHEN** the tool feeds the frame via `feedExecFrame`
- **THEN** the tracked `InputRef` carries `path: "/etc/passwd"` verbatim, and `attestInputs` later drops it at the container-prefix bound, naming that bound rather than reporting a missing in-tree file

#### Scenario: Missing or disabled frame degrades to no inputs

- **GIVEN** an `ExecResult` whose `provenance` is absent or has `disabled: true`
- **WHEN** the tool feeds it via `feedExecFrame`
- **THEN** the command is recorded with an empty `inputs` array and no error is thrown

#### Scenario: A disabled frame is reported, not silently emptied

- **GIVEN** an `ExecResult` whose `provenance` has `disabled: true`
- **WHEN** the tool feeds it via `feedExecFrame`
- **THEN** a warning naming the command SHALL be logged, so a total capture failure is
  distinguishable from a command that genuinely touched no files

#### Scenario: A recovered step rebuilds its lineage from the call records

- **GIVEN** a step whose `execute_command` calls completed, and a workflow that recovers in a new process
- **WHEN** the loop replays the calls from the step cache
- **THEN** the sandbox runs no command again
- **AND** the fold feeds each cached frame to the new collector, in call order, and the collector holds the same command records as before
