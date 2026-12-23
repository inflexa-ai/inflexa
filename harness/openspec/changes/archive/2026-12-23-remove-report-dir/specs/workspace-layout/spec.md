# Spec Delta

## REMOVED Requirements

### Requirement: Flat report output directory

**Reason**: Nothing writes `reports/{reportId}`. A report session writes under its own directory (see "The page of a report session lives under one named directory").

**Migration**: None. No host reads the directory.

## MODIFIED Requirements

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

The rule applies to a step id only. Each other safe id, for example a run id or a thread id,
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

- **GIVEN** a run id of 80 letters
- **WHEN** `runDir` composes the path for that id
- **THEN** the path builder accepts the id, because the label rule applies to a step id only

#### Scenario: The literal step ids obey the rule

- **WHEN** the harness uses `synthesis`, `profile`, `derive`, or `extract` as a step id
- **THEN** that id is a valid label value

### Requirement: Each analysis has a workspace tree

Each analysis SHALL have a workspace tree rooted at the embedder-resolved workspace root (`resolveWorkspaceRoot(resourceId)` — see the workspace-root-resolution capability) containing `data/` for immutable input files (per-file directories under `data/inputs/`, staged by the embedder before any run), `runs/` for workflow-run artifacts, and `report-sessions/` for the page of a report session. Host paths carry no `{resourceId}` segment — the resolved root already identifies the resource. The `data/` tree SHALL be treated as read-only by every surface; only the work directory of a step, or one declared session write tail, is writable.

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
