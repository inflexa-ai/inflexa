# Proposal

## Why

A person can put the name of a point on a chart, and the view of a table keeps it. The view of cells has no place for such names, thus a link or a stored tab loses them.

## What Changes

- The view of cells gets the member `labels` with `points`: the rows whose name shows on the map, as the view of a table has it.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `workbench-view`: the view of cells names its labelled points.

## Impact

- `src/contracts/view.ts`. The schema refuses a member that it does not know. Thus a host takes this version before its app.
