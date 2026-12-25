# Proposal

## Why

A person can show each sample of a large category. The points then hide the box, its median, and the whisker of a bar. The app and the picture of the agent also paint the same points in different shades. The label `p 0.021` over two groups has no sign, and the design of the workbench has one.

## What Changes

- The lines of a box draw over its samples when a category has more than 200 of them. The whisker of a bar of means always draws over its samples.
- A layer of 2,000 points or more has the same paint in the picture of the agent and in the plot of the app.
- The label of a test is `p = 0.021`, and `p < 0.0004` for a stored p value of 0.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `view-look`: the lines over many samples, and the label of a test.
- `workbench-chart`: one paint for many points.

## Impact

- `harness/src/report-render/`. No contract changes, and the charts of a report do not change.
