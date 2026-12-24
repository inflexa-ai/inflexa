# Proposal

## Why

A map of cells draws one group after the other, thus the last group covers the others where the cells lie together. In a dense place one group takes up to 11 times its fair part of the picture. The app and the picture of the agent also draw the cells in different orders, thus a person and the agent do not see the same map.

## What Changes

- One function of the contracts gives the draw slice of a cell from its index. The app imports it.
- The embedding draws the cells of its groups in the order of the slices. The groups change their turn in each slice, thus no group is always on top.
- A filter keeps the slice of each cell.

The colors, the names of the groups, and an embedding with a color of numbers stay as they are.

## Capabilities

### New Capabilities

- `cell-draw-order`: the order in which a map draws its cells, for the app and for the agent.

### Modified Capabilities

None.

## Impact

- `harness/src/contracts/cell-draw-order.ts`, a new export path with no import.
- `harness/src/report-render/figures/embedding.ts`: an embedding by group, also in a report, has more series, and each one keeps its rows.
