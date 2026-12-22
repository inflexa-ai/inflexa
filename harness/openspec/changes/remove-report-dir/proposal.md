# Proposal

## Why

`reportDir` builds the path of a report folder that nothing writes and nothing reads. A report session has its own directory.

## What Changes

- The requirement of the flat report directory goes, with the function `reportDir`.
- The safe-id rule names a run id as its example, because no path has a report id.

## Capabilities

### Modified Capabilities
- `workspace-layout`: one requirement less, a tree with no `reports/`, and a different example.
- `workspace-root-resolution`: the interior layout has no `reports/`.

## Impact

- `src/workspace/paths.ts`. No host calls the function.
