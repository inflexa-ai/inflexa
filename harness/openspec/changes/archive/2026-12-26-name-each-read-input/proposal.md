# Proposal

## Why

A person uploads a file and starts a run at once. No listing saw the file yet, thus it has no item, and the reconcile of the step drops the read with one line in the log. The recorded inputs of the result then do not name its data. The same happens to an output of another analysis that no item from before the start stands for, and to each read when the host does not answer at the end of the step.

## What Changes

- At the end of a step, the reconcile takes the version of a project file with no earlier item from the host. It names that version only when the file came to its path before the start of the step.
- Each other read of a project file or of an output of another analysis keeps its path, with the hash `unknown:{runId}/{stepId}`: the version is not known.
- A path that is not there and that nothing names, and a folder, still lose their edge, because the capture also reports opens that failed.
- A listing of the host gets a limit of 60 seconds in the reconcile, thus the host never holds the end of the step.
- **BREAKING** for a host: `ListedFile` has the required field `changedAt`, and `InputRef.hash` can have the scheme `unknown:`, then with no `size` when the host gave none.
- The cli shows such a file as "version not known" (the change `show-an-unknown-version` in `cli/`).

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `artifact-manifest`: each read of a project file or of another analysis is recorded.
- `exec-provenance-lineage`: what the reconcile records when it cannot name the version.
- `host-files`: the time that a file came to its path.

## Impact

- `harness/src/execution/reconcile-manifest.ts`, `harness/src/state/items.ts` (no migration), `harness/src/workspace/` (`host-files.ts`, `confined-open.ts`, `disk-files.ts`, `read-access.ts`), `harness/src/provenance/types.ts`, `harness/src/lib/metrics.ts` (the reasons `project-absent` and `project-directory` of a dropped input take the place of `project-version`, and `other-analysis-changed` is gone).
- A host that realizes `HostFiles` gives `changedAt`. A storage gives the time of the object.
- A reader of the recorded inputs must not compare a hash with the scheme `unknown:`, and must not show it as a checksum. The provenance kernel takes the hash as opaque text.
