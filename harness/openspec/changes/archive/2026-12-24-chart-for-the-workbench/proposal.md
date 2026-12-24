# Proposal

## Why

The app and the agent draw the same volcano plot with two pieces of code, thus the names, the counts, and the axes can differ. The builder of the harness cannot serve the app yet: its option has a legend and titles that the app draws itself, and each point is an object with a name, which is slow for a large table.

## What Changes

- A new browser-safe function gives the chart of a view for a live plot: the option with no legend, tooltip, tool buttons, or axis titles, and beside it what the app needs to draw them.
- A layer of points is one flat list of numbers, and the chart runtime draws a large layer as one path.
- Beside each layer stands the place in the file of each of its points, thus a hover and a selection find the row.
- The picture of the agent and the plot of the app come from one derivation, with the same facts.

A report and the card of the chat do not change.

## Capabilities

### New Capabilities

- `workbench-chart`: the chart of a view for a live plot in an app.

### Modified Capabilities

None.

## Impact

- `harness/src/report-render/`: two new modules, and the rows of the points beside a derived chart.
- The web client can import the function and give it typed columns. No wire contract changes, and there is no new package.
