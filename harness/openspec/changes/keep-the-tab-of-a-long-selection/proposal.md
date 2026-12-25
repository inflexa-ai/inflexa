# Proposal

## Why

The text of a view has a limit, and the check removes whole parts above it. A lasso with 64 corners beside long filters passes the limit when its names are gone too. The check then removed the open tab, thus the agent read neither the file, nor the chart, nor the filters.

## What Changes

- The check removes the selection before it removes the open tab, and the note `the selection` says so.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `workbench-view`: the part that goes before the open tab.

## Impact

- `fitView` of `contracts/turn-references`, for the app and for the host. No shape changes.
