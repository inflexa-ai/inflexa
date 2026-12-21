# Proposal

## Why

The agent sends what `list_launch_dir` lists to a model provider. Today the walk of that tool follows a symbolic link or a junction out of the launch folder, lists the cached path of an anchor whose marker check failed, and queues one `stat` for each entry of a folder at one time (inflexa#1121). Staging also copies a file when its link fails, also after a clean probe, and an add needs no consent: the decision of 2026-12-17 permits a copy only with the warning. A timeout retry of the run synthesis read adds an open server read for each retry (a review finding of inflexa#1117).

## What Changes

- The walk of `list_launch_dir` follows no link and no junction, reads one folder at a time with a fixed count of `lstat` calls in flight, and stops at an entry limit with `truncated`. It gives the size of each file, thus the tool reads no size a second time.
- `list_launch_dir` lists only a folder whose marker the check proved, at its real path, and refuses a marker that a link gives. Its anchor resolve writes no heartbeat.
- One function makes the `(dev, ino)` key of the walk, of the source rules, and of the pass.
- **BREAKING** for a client that does not send `copy`: `POST /api/v1/projects/:projectId/sources` and `POST /api/v1/analyses` with paths take an optional `copy`: the paths of the copy warning that the person saw, which the probes give as `copyPaths`. When the copy warning of the add names a path that `copy` does not name, the server answers 409 `conflict` with the warning and its paths, and adds nothing.
- Each item keeps the consent of the person to a copy. A pass copies a file only for an item with that consent. Else it skips the file, counts it as `uncopied`, and the view of the source tells the person to add the item again. The probe of the project and its add warn for an item that has uncopied files.
- The TUI, `inflexa source add`, and `manage_sources` send the consent after the person saw the warning.
- `GET {A}/run/:runId/synthesis` joins a read of the same record that is in flight.

## Capabilities

### New Capabilities

### Modified Capabilities
- `launch-dir-listing`: the walk stays in the verified launch folder, has a bound, and the result can be truncated.
- `project-sources`: a copy needs the consent of the person; a pass skips a copy with no consent; the add command and the agent give the consent.
- `local-server`: the add routes take `copy` and answer 409 with the warning; the probe warns for uncopied files; the synthesis read of a run joins a read in flight.

## Impact

- `cli/src/modules/staging/staging.ts`, `cli/src/modules/harness/launch_dir_tool.ts`, `rules.ts`, `pass.ts`, `link.ts`.
- `cli/src/server/routes/sources.ts`, `analyses.ts`, `runs.ts`; `cli/src/api/sources.ts`, `analyses.ts`.
- agent.db: a consent column on `source_items`, an uncopied count on `source_item_states` (one migration).
- The TUI add flows, `inflexa source add`, `manage_sources`.
- Flamme must send `copy`, the paths of the warning that it showed, after "Continue" in the same release. Without it, "Continue" gets the 409.
