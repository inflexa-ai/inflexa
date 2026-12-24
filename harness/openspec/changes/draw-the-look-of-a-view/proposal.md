# Proposal

## Why

A person sets the limits of an axis, hides a group, or names a gene in the app, and the view of the message carries it. The agent then looks at a picture without these settings, and the builder gives the app a plot without them. Also, a name on a volcano plot can lie on a cut-off line or on another name.

## What Changes

- A volcano plot, an MA plot, and a scatter plot draw the limits and the log scale of the axes, the chosen and the top names, the look, and the hidden groups of a view. The picture of the agent and the plot of the app draw them the same.
- Limits with no point between them give a reason and no picture.
- No name lies on another name, on a cut-off line, or on the label of one, also in a report.
- **BREAKING** for the web client, which has no release with it: the function for the live plot takes the size of the chart, because the names are placed for one size.

Each other type of chart still says in `leftOut` what it does not draw.

## Capabilities

### New Capabilities

- `view-look`: how a chart draws the axes, the names, the look, and the hidden groups that a person set.

### Modified Capabilities

- `workbench-chart`: the app gives the size of its plot, and the named points can differ between two sizes.

## Impact

- `harness/src/report-render/`: one new module under `deriveView`, and the places of the names in the volcano plot.
- A volcano plot in a report can put a name at another side of its point, and it states the end of its p axis.
- No wire contract and no package changes.
