# Proposal

## Why

A person draws a bar chart by `arm` and also groups it by `arm`, and some rows have no arm. When the person hides the rows with no group, nothing leaves the plot. The axis gives these rows the name `No group` since the change `name-the-rows-with-no-category`. The group is the same cell, thus it also got this name, and no longer null.

## What Changes

- In a bar, a line, a scatter, and a box chart, the rows with no group have the group null, and their series does not have the name `No group`, also when the group column is the category column too. Only the axis shows `No group`.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `report-render`: a group column that is the category column too.

## Impact

- `harness/src/report-render/chart.ts`. The app and the picture of an agent use the same code.
- A report with such a chart has no `No group` entry in its legend. The chart of each other group column has none already.
