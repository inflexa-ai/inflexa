# One list of chart types for the view and for the reports

## Why

A report draws types that a live view does not have: pie, radar, stacked and normalized bar, oncoprint, lollipop, and locus zoom. An agent then draws them with a free option of the chart library, and a person gets a picture with no rows behind it. Two lists also let the types drift apart again.

## What Changes

- One list gives the types of a chart. A report and a view take their types from it, and a type with no member in the view does not compile.
- **BREAKING** for a reader that has a case for each type of a view: the view has seven more types, with the names of the reports.
- A pie can be a donut.
- A lollipop can name the table of its protein domains, and a locus plot the table of its genes. Such a table is a file of the view, thus the access decision covers it.
- The live chart gives the rows and the colors of the new marks.
- A stacked bar and a normalized bar draw the settings that a bar draws.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `workbench-view`: the types of the view, and the second table of a lollipop and of a locus plot
- `workbench-chart`: the rows and the colors of parts, slices, polygons, and lollipops
- `view-look`: the settings of a stacked bar

## Impact

- `src/contracts/chart-types.ts`, `src/contracts/view.ts`, `src/contracts/report-blocks.ts`
- `src/report-render/` (the derivation, the settings, and the live chart)
- the reader of the files of a view, and its access decision
- An app draws the new types with the same option as before. It loads the track as it loads the tree of a heatmap.
