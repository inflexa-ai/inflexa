# Proposal

## Why

At the end of a step the harness works out which version of a file the step read: it compares the version now with an item from before the start, and with times. A file that changed at the wrong moment gives "version not known", and a member of a dataset can show an old version. A host that fixes the versions for a step knows the exact answer.

The harness also makes its own list of the results of a step. A host that stores the results makes a second list with other rules, thus a file can be stored and in no list of a person.

## What Changes

- The registry of a host answers two questions about a step: which version of a file the step could read, and which files are its results. The harness asks, and it does not work out either one.
- The realization for a disk answers both for the local app: a file that did not change since the start of the step has its version of now, and the results are the regular files of the folder.
- The step releases its machine before the harness asks for the results. A program that a command left in the background can write until the machine goes.
- A link to a file of the same step can be a result, and its row names the target. A file that cannot be stored is only under the files that are not stored, and one such file never fails the step.
- **BREAKING** for a host: `ArtifactRegistry` has the required functions `versionsRead` and `resultsOf`. `HostFiles` has no `changedAt`.
- In the local app, a file that changed after the last profile and before the step shows its version, and a member of a dataset shows its own version. An old run keeps what it recorded.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `artifact-manifest`: the source of the results and of the versions.
- `exec-provenance-lineage`: the version of a read beyond the own tree.
- `host-files`: the time of a listed file goes.
- `project-items`: the target of a link.
- `host-hooks`: the two functions in the table.

## Impact

- `harness/src/execution/` (`artifact-registry.ts`, `reconcile-manifest.ts`, `post-step.ts`, `post-step-pipeline.ts`, `noop-artifact-registry.ts`), `harness/src/workflows/sandbox-step.ts`, `harness/src/state/items.ts` with one migration, `harness/src/workspace/`.
- `cli/`: its registry takes the realization for a disk.
