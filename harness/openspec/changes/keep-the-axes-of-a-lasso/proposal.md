# Proposal

## Why

The line between two corners of a lasso is straight on the drawn axes. The rule held no axis, thus each reader took the axes of the chart that shows now. After a person changes an axis or the chart, the same lasso held other rows, and the count of the selection was wrong.

## What Changes

- **BREAKING (no release holds the old form)**: `x` and `y` of a lasso over a table are each `{ column, log, zero }` in place of the name of a column. `log` says that the axis draws the logarithm. `zero` is the value at whose place this axis draws a 0, and null says that a 0 is outside.
- `contracts/view` exports `lassoTest(rule)`, which gives the test of a point. The app, a server, and the pictures of the agent count with it.
- In the harness, the filter of a table is the one reader that counts the rows of a lasso. The pictures of the agent take their rows from it. An app uses the export in its own release.
- The closed list of the notes of a view takes the note of an app about the names of selected cells. The selection of cells names their largest groups, and the agent must know it.
- A filter by a lasso no longer reads the axes of the view.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `workbench-view`: the axes of a lasso, its one test, and the note on the names of selected cells.
- `table-cells`: the filter by a lasso.

## Impact

- `contracts/view`: the rule of a lasso in a filter and in a selection of a table. A lasso on a map of cells does not change, because the axes of a map are linear.
- `VIEW_VERSION` stays 1, because no published harness holds a view.
- The tool that draws a view takes the new form from the schema.
