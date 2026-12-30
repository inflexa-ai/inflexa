## Why

A table of observations already contains the data for a frequency chart. A person or assistant can draw it directly from the table.

## What Changes

- Count rows when a supported chart omits its Value column.
- Give the number of counted and skipped rows, and give the contributing rows of each mark.
- Refuse a Kaplan-Meier view that uses the same column for time and event.

## Capabilities

### New Capabilities

### Modified Capabilities

- `chart-look`: Row counts from filtered tables and distinct Kaplan-Meier time and event roles.
- `workbench-chart`: Source rows of each count mark.

## Impact

The harness view schema, shared chart builder, and agent evals change.
