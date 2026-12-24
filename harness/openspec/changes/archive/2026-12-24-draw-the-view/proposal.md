# Proposal

## Why

The agent reads the view that the person has open, and it cannot look at it. `draw_chart` takes another form of the same description, only from a CSV file, only up to 20,000 rows, and with no filter. Thus the agent sees another picture than the person, or none.

## What Changes

- `draw_chart` takes a `view` of a table in place of `figure`. The agent copies it from the message, or it writes one. **BREAKING** for a stored call with `figure`, which only the history of a thread holds.
- The six basic types of the view draw too: scatter, embedding, bar, line, histogram, and box.
- The filters of the view decide the rows.
- The file can be CSV, TSV, JSON, or Parquet, also compressed with gzip. The limits are 16 MiB for a file and 500,000 cells of the used columns, in place of 20,000 rows.
- A picture with many points draws one point for each pixel, and the points at the ends of each axis. The counts come from all rows.
- The result gives facts beside the picture: the rows before and after the filters, the count of each group, the named points, and the members of the view that the picture does not show.
- One reader decides what a cell is: missing, a number, or text. A web client can import it, thus both sides count the same rows.
- The JSON schema of a tool no longer marks an input member with a default as required. This is true for each tool, because one function makes the schemas. Only the list `required` changes.

## Capabilities

### New Capabilities

- `table-cells`: what a cell of a table is, and which rows pass a filter of a view.

### Modified Capabilities

- `chart-look`: the input, the limits, and the result of `draw_chart`.

## Impact

- `tools/display/draw-chart.ts`, `tools/display/draw-figure.ts`, `report-render/figure-card.ts`, `report-render/chart-export.ts`, `workspace/decode-tasks.ts`, `lib/host-workers.ts`, `tools/define-tool.ts`, and two new modules with no Node code: `contracts/table-cell.ts` for the cells, and `report-render/view-rows.ts` for the filters.
- The card of a figure in the chat keeps its contract. A web client changes nothing.
- A report draws the same figures.
- No migration, and no new package.
