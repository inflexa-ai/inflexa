# Charts from raw statistics

## Why

A table can hold the data for a ROC curve, a QQ plot, or a line of means before it holds the coordinates. A view can calculate these plots from the file without a run.

## What Changes

- Accept scores and observed classes for a ROC curve and its area under the curve.
- Accept one column of p values for a QQ plot.
- Add a mean calculation by x and group to the line chart.
- Give the number of used and excluded rows, and give a reason for a refusal.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `chart-look`: Accept raw columns and define the calculations.
- `view-look`: Derive these plots and their facts for the workbench and the agent.

## Impact

The table view contract and the shared chart builder change. Existing chart forms remain valid. The chart panel adopts the new contract in a separate change.
