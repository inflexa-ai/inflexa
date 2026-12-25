# Proposal

## Why

The workbench of the apps has controls that the view of a tab cannot hold: the color of a volcano plot, more than one selected row, the genes in the table of cells, the zoom of a volume, and settings of a file and of a genome. Thus the agent does not know what the person sees, and a link does not open it again. The contract closes with the next release, and no released harness holds a view yet.

## What Changes

- A volcano plot of a view takes a `group` or a `color`, as a scatter plot does. With neither, its colors show the change, as before. The figure draws them in the chat, in an app, and in a report.
- The cut-off of the effect of a volcano plot of a view can be 0.
- A selection of a table and of cells takes a list of rows.
- A selection of values or of a range can name one group of the chart.
- A filter of a range and a filter of values take the same group, and a filter of a range can remove its rows.
- The filters of cells take a list of rows, as the filters of a table do.
- The view of cells names the genes that its table shows as columns, and one rule says which column holds the names of the cells.
- The view of a volume holds its camera and, for a series with no place in mm, its slice.
- The view of a file holds the hidden code and the text size, and the view of a genome holds its hidden tracks.
- A color column with no number gives a reason in place of a plot with no point.

Each new member is optional or has a default, thus each earlier view stays correct and the version of the view stays 1.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `workbench-view`: the new members and rules of a view.
- `chart-look`: the colors of a volcano plot, and the refusal of a color column with no number.
- `report-render`: the figure of a volcano plot takes a group or a color.

## Impact

- `harness/src/contracts/view.ts`, the volcano figure, and the composition in `harness/src/report-render/`.
- The web clients read and write the new members. Each change is additive for them.
