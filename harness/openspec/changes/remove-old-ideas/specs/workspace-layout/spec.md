## ADDED Requirements

### Requirement: Each analysis has one workspace tree for its own files

Each analysis SHALL have a workspace tree rooted at the embedder-resolved workspace root (`resolveWorkspaceRoot(resourceId)` — see the workspace-root-resolution capability) containing `runs/` for workflow-run artifacts, `conversation-sessions/` for the files of a chat, and `report-sessions/` for the page of a report session. The tree of a new analysis holds no copy of a project file. An analysis from an earlier version can still hold its old inputs under `data/inputs/`, and no write of a chat or of a step lands there. Host paths carry no `{resourceId}` segment — the resolved root already identifies the resource. In a sandbox, only the work directory of a step, or one declared write tail, is writable.

A sandbox write tail is a workspace-relative path that a sandbox creation declares in place of the work directory of a step. Each segment passes the safe-id discipline of the step builder. The session derivation declares `report-sessions/{threadId}/derived`, and the run path declares none, thus the run mounts stay as they are.

#### Scenario: A declared write tail is the one writable mount
- **WHEN** a sandbox creation declares a write tail
- **THEN** the container holds the tree read-only and that tail read-write, and no work directory of a step mounts

#### Scenario: The old inputs of a stored analysis stay as they are
- **GIVEN** an analysis from an earlier version with files under `data/inputs/`
- **WHEN** a chat or a step resolves a write below `data/inputs/`
- **THEN** the write is refused, and the old inputs stay unchanged

## MODIFIED Requirements

### Requirement: The page of a report session lives under one named directory

The page of a report session and its staged assets MUST live at `{workspaceRoot}/report-sessions/{threadId}/`. The thread id names the directory, thus one session owns one directory and two sessions never collide.

One helper of the workspace paths MUST compose that directory, workspace-root-relative. Each sibling path builder takes the same form, thus a reader meets one shape. Each caller joins the root that it holds already.

The helper MUST assert the thread id, exactly as each sibling path builder asserts its own. An id reaches a path builder from a caller, and one crafted segment climbs out of the root. One rule at every builder beats a judgment for each one.

Each surface that reads or writes the page MUST call the helper, and no surface MUST compose the layout of its own. A path that two modules spell by hand is a layout that a later change breaks in one place alone.

The helper MUST be on the front door of the package. A host that reads or removes the files of a session then names each directory through the harness, and it restates no layout.

#### Scenario: The preview writes through the helper

- **WHEN** the preview tool writes the page of a session
- **THEN** the page and its assets land under the directory that the helper gives

#### Scenario: One directory for each session

- **GIVEN** two report sessions of one analysis
- **WHEN** each renders its page
- **THEN** the two pages sit in two directories, and neither overwrites the other

#### Scenario: An embedder reaches the layout through the package

- **WHEN** an embedder reads or removes the page files of a report session
- **THEN** it composes each path with the exported helper, and it spells no directory name

## REMOVED Requirements

### Requirement: Each analysis has a workspace tree

**Reason**: No host stages inputs under `data/inputs/` any more.

**Migration**: The added requirement gives the tree of a new analysis without them, and it keeps the old inputs of a stored analysis read-only.
