# Proposal

## Why

A map draws its groups in turns, and the contract gives the turn from the categories of the group column. A Parquet file from pandas holds the categories of a column. The picture of the agent took the first appearance of each group also for such a file. Thus the picture did not obey the contract.

## What Changes

- A map of a Parquet file draws its groups in the order of the categories. A category with no cell counts.
- A file with no categories, for example a CSV, keeps the order of the first appearance.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `cell-draw-order`: the scenarios of a file with categories.

## Impact

- `ViewColumn` of a text column can hold `categories`. An app that gives its own table to the chart of a view can set it. The member is additive.
- The colors of the groups do not change.
