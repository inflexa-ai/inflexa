# Spec Delta

## ADDED Requirements

### Requirement: The imports directory holds the copies from outside sources

The analysis tree MUST hold `imports/` for the copies from an outside source, for example `imports/github/<owner>/<repo>@<sha>/`. Only a clone tool MUST write under `imports/`. Each other mutate surface MUST refuse a write under it. A sandbox MUST see it read-only.

#### Scenario: A write_file under imports

- **WHEN** the conversation agent calls `write_file` on `imports/github/acme/pipelines@0a1b2c/x.R`
- **THEN** the write is refused, and the file stays unchanged

#### Scenario: A step reads a cloned file

- **GIVEN** a clone under `imports/github/acme/pipelines@0a1b2c/`
- **WHEN** a step script reads a file under it
- **THEN** the read succeeds, and a write to it from the sandbox fails

## MODIFIED Requirements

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
