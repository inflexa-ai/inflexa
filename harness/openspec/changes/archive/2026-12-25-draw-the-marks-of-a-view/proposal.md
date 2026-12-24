# Proposal

## Why

A person selects points of a volcano plot and keeps them, but a bin of a histogram, a bar, and a box give no rows to the app. A bar chart of observations draws the bars of one category over each other, thus it shows only the longest one. The groups of a histogram have no place in the view, and the settings of a view do nothing on a bar, a line, a histogram, or a box plot.

## What Changes

- The chart of the app gives the rows of each bar, bin, box, and point of a line, and the range of the values of each bin.
- **BREAKING** for a caller of the chart of the app: the rows of a series are one place for each point, or a list of places for each mark.
- A selection can be a range of one column.
- A bar chart of a view draws the mean and the standard deviation of the rows of a bar, when a bar has more than one row.
- A view can show or hide one point for each row over the bars and the boxes.
- A histogram of a view takes a column of groups, stacked or overlaid.
- The axes, the look, and the hidden groups of a view draw on a bar chart, a line chart, a histogram, and a box plot.
- A histogram of a view has at most 200 bins, and a histogram of a report at most 1,000.
- A volcano plot names 8 genes, in a report too.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `workbench-view`: the range rule of a selection, the groups of a histogram, and the samples of the look.
- `workbench-chart`: the rows and the ranges of the marks.
- `view-look`: the settings of the four types, the means, the samples, and the limit of the bins.
- `report-render`: the count of the names of a volcano plot, and the limit of the bins.

## Impact

- `harness/src/contracts/view.ts`, `harness/src/report-render/`, and the description of `draw_chart`. The contract of the view only gets new members.
- The web client narrows the rows of a series.
- A chart of a report stays as it is, but for the 8 names of a volcano plot and a histogram with more than 1,000 bins.
