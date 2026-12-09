# workspace-layout Specification

## Purpose

Define the on-disk workspace layout the harness owns for each analysis — the
single directory tree under which input data, workflow-run artifacts, and report
output live. The layout is the physical counterpart to the frame-aware path
model: the canonical resolver (`workspace/paths.ts`) maps every agent-supplied
path into this tree, and the sandbox mount strategy mirrors it (full analysis
tree mounted read-only at `/{resourceId}`, the work directory of the active step
mounted read-write at `/{resourceId}/runs/{runId}/{stepId}/work`). Because the structure is
derived in one module, a file a step writes is read back by the read surface at
the identical path, and the same path teaching holds in prompts, tools, and the
scripts agents run.

The tree is rooted at the embedder-resolved workspace root (see the
workspace-root-resolution spec); host paths carry no `{resourceId}` segment.

## Requirements

### Requirement: Per-analysis workspace tree

Each analysis SHALL have a workspace tree rooted at the embedder-resolved workspace root (`resolveWorkspaceRoot(resourceId)` — see the workspace-root-resolution capability) containing `data/` for immutable input files (per-file directories under `data/inputs/`, staged by the embedder before any run), `runs/` for workflow-run artifacts, `reports/` for flat report output, `report-sessions/` for the page of a report session, and `imports/` for the copies from outside sources. Host paths carry no `{resourceId}` segment — the resolved root already identifies the resource. The `data/` tree SHALL be treated as read-only by every surface; only the work directory of a step, or one declared session write tail, is writable. A clone writes only under `imports/`.

A sandbox write tail is a workspace-relative path that a sandbox creation declares in place of the work directory of a step. Each segment passes the safe-id discipline of the step builder. The session derivation declares `report-sessions/{threadId}/derived`, and the run path declares none, thus the run mounts stay as they are.

#### Scenario: New analysis workspace structure

- **WHEN** an analysis workspace is initialized
- **THEN** the `data/` directory holds the immutable inputs and `runs/` is
  created on demand when the first workflow run starts

#### Scenario: Input files are immutable

- **WHEN** any mutate surface resolves a write whose path falls under
  the workspace root's `data/`
- **THEN** the write SHALL be rejected (it is outside the step's writable
  working directory) and the input bytes SHALL remain unchanged

#### Scenario: A declared write tail is the one writable mount
- **WHEN** a sandbox creation declares a write tail
- **THEN** the container holds the tree read-only and that tail read-write, and no work directory of a step mounts

#### Scenario: The imports directory appears with the first clone

- **WHEN** the first clone of an analysis runs
- **THEN** the clone makes `imports/` and writes its files under it

### Requirement: Run and step directory structure

A workflow run SHALL create `{workspaceRoot}/runs/{runId}/` and, per sandbox-agent
step, a step directory `{workspaceRoot}/runs/{runId}/{stepId}/`. The step
directory SHALL hold the work directory `work/` of the agent and the `summary.md`
of the host beside it. The work directory is the agent's writable working
directory and the one writable mount of its sandbox: relative paths resolve
against it and writes are confined to it. The host SHALL pre-create the work
directory and no subdirectory of it. The agent gives the work directory its own
structure. A step that ran before the work directory existed holds its files and
its `output/summary.md` in the step directory, and a reader of a summary SHALL
read that path when `summary.md` is absent.

#### Scenario: Workflow run creates scoped step directories

- **WHEN** a workflow run starts and a step begins
- **THEN** `runs/{runId}/{stepId}/work/` SHALL exist under the workspace root, empty, as the working directory of the agent

#### Scenario: Multiple runs coexist

- **WHEN** multiple runs complete for the same analysis
- **THEN** each run SHALL have its own `runs/{runId}/` directory with
  independent per-step outputs

#### Scenario: The summary is beside the work directory

- **WHEN** a step completes with a non-empty summary
- **THEN** the summary is at `runs/{runId}/{stepId}/summary.md`, outside the writable mount of the agent

### Requirement: Flat report output directory

The canonical flat report-output directory for an analysis SHALL be
`{workspaceRoot}/reports/{reportId}`, produced by `reportDir(...)` joined onto the
resolved workspace root. This path is part of the per-analysis tree and is
validated so `reportId` cannot contain path-traversal characters.

#### Scenario: Report directory resolves under the analysis tree

- **WHEN** the report directory for `reportId` is computed
- **THEN** it SHALL return `reports/{reportId}` under the resolved workspace
  root, and SHALL reject ids that are not safe path segments

### Requirement: The page of a report session lives under one named directory

The page of a report session and its staged assets MUST live at `{workspaceRoot}/report-sessions/{threadId}/`. The thread id names the directory, thus one session owns one directory and two sessions never collide.

One helper of the workspace paths MUST compose that directory, workspace-root-relative. Each sibling path builder takes the same form, thus a reader meets one shape. Each caller joins the root that it holds already.

The helper MUST assert the thread id, exactly as each sibling path builder asserts its own. An id reaches a path builder from a caller, and one crafted segment climbs out of the root. One rule at every builder beats a judgment for each one.

Each surface that reads or writes the page MUST call the helper, and no surface MUST compose the layout of its own. A path that two modules spell by hand is a layout that a later change breaks in one place alone.

The helper MUST be on the front door of the package. A host that removes the files of a purged session then names each directory through the harness, and it restates no layout.

#### Scenario: The preview writes through the helper

- **WHEN** the preview tool writes the page of a session
- **THEN** the page and its assets land under the directory that the helper gives

#### Scenario: One directory for each session

- **GIVEN** two report sessions of one analysis
- **WHEN** each renders its page
- **THEN** the two pages sit in two directories, and neither overwrites the other

#### Scenario: An embedder reaches the layout through the package

- **WHEN** an embedder removes the page files of a thread that a purge erased
- **THEN** it composes each path with the exported helper, and it spells no directory name

### Requirement: A step id is a valid label value

The plan validator (`src/schemas/validate-plan.ts`) MUST accept a step id only if it is a safe
id and a valid label value. A valid label value has 1 to 63 characters, and it holds only
letters, digits, `.`, `_`, and `-`. Its first character and its last character MUST each be a
letter or a digit. If a step id does not obey this rule, the validator MUST refuse the plan.
The message MUST give the rule, thus the planner can make the plan again.

The safe-id rule (`SAFE_ID` in `src/workspace/paths.ts`) has no length limit. It also lets `_`,
`.`, and `-` start or end an id. But the step id becomes the value of the sandbox label
`cortex/step-id`, and the harness does not change a label value (see the sandbox-labels spec).
Thus the validator refuses a bad step id at plan time, before the K8s API server can refuse the
spawn of the step.

The rule applies to a step id only. Each other safe id, for example a report id or a thread id,
keeps the safe-id rule alone. Each literal step id of the harness (`synthesis`, `profile`,
`derive`, and `extract`) obeys the rule too.

#### Scenario: A step id longer than 63 characters is refused

- **GIVEN** a plan with a step id of 64 letters
- **WHEN** the plan validator runs
- **THEN** the validator refuses the plan
- **AND** the message gives the rule of a valid label value

#### Scenario: A safe id with a separator at one end is refused as a step id

- **GIVEN** a plan with the step id `_qc`, which is a safe id
- **WHEN** the plan validator runs
- **THEN** the validator refuses the plan, because `_qc` starts with `_`

#### Scenario: A step id at the limit is accepted

- **GIVEN** a plan with a step id of 63 characters that starts and ends with a letter, and that holds `.`, `_`, and `-` between them
- **WHEN** the plan validator runs
- **THEN** the validator accepts the step id

#### Scenario: A different safe id keeps the safe-id rule

- **GIVEN** a report id of 80 letters
- **WHEN** `reportDir` composes the path for that id
- **THEN** the path builder accepts the id, because the label rule applies to a step id only

#### Scenario: The literal step ids obey the rule

- **WHEN** the harness uses `synthesis`, `profile`, `derive`, or `extract` as a step id
- **THEN** that id is a valid label value

### Requirement: The scratch of a conversation lives under one named directory

The scripts of a conversation and the files that they derive MUST live at `{workspaceRoot}/conversation-sessions/{threadId}/`: the scripts under `scripts/`, and the derived files under `derived/`. A script MUST write only into `derived/` of its own conversation. Thus a script cannot replace an input, a run output, or a file of a different session.

#### Scenario: A derived file lands in the scratch of its conversation

- **WHEN** a script of thread `t-1` writes `top.csv`
- **THEN** the file is at `conversation-sessions/t-1/derived/top.csv`

### Requirement: The imports directory holds the copies from outside sources

The analysis tree MUST hold `imports/` for the copies from an outside source, for example `imports/github/<owner>/<repo>@<sha>/`. Only a clone tool MUST write under `imports/`. Each other mutate surface MUST refuse a write under it. A sandbox MUST see it read-only.

#### Scenario: A write_file under imports

- **WHEN** the conversation agent calls `write_file` on `imports/github/acme/pipelines@0a1b2c/x.R`
- **THEN** the write is refused, and the file stays unchanged

#### Scenario: A step reads a cloned file

- **GIVEN** a clone under `imports/github/acme/pipelines@0a1b2c/`
- **WHEN** a step script reads a file under it
- **THEN** the read succeeds, and a write to it from the sandbox fails
