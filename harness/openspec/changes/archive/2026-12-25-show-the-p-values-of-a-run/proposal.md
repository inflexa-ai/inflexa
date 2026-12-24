# Proposal

## Why

A person compares two groups in a box plot and wants the p value over them. A p value that the app computes from the drawn points can differ from the test of the analysis. Thus the plot shows only the p values that a run computed.

## What Changes

- A bar chart and a box plot of a view can name a table of tests: a file of a step of a run, with the two compared groups and the p value of each test.
- The chart draws a bracket with the p value over the two groups.
- A p value draws only when it is true for the drawn rows. The filters of the view also pick the tests. When they cannot, no p value draws, and the facts say so.
- A person who cannot read the table of tests gets no content of the view through the agent.

The app and the harness compute no test.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `workbench-view`: the table of tests of a chart, and its file in the access decision.
- `view-look`: the brackets with the p values.

## Impact

- `harness/src/contracts/view.ts`, `harness/src/report-render/`, `harness/src/tools/display/draw-view.ts`, `harness/src/workspace/decode-tasks.ts`, and `harness/src/app/turn-references.ts`. The contract only gets new members.
- `ViewTables` gets the optional table of tests. The web client reads that file and gives it.
- The code in `report-render/` changes for the views only. The charts of a report do not change.
