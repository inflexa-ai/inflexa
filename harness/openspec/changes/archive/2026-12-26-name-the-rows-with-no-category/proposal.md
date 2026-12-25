# Proposal

## Why

A chart with an empty cell in its category column prints `undefined` under the axis, and also in the legend of a stacked bar and at the corner of a radar. The outliers of a box chart with groups stand on the middle of the category, thus nobody sees the box that they belong to. The app draws the two right, thus an agent and a person see different pictures.

## What Changes

- The rows with no category have the name `No group`, on each chart type that draws them. A composition and a dot plot draw no such row, as today.
- The outliers of a grouped box chart stand over the box of their group.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `report-render`: the name of the rows with no category, and the place of an outlier.

## Impact

- `harness/src/report-render/`: `chart.ts`, `design.ts` (`NO_GROUP_NAME`), `view-rows.ts`, `figures/common.ts`, `figures/heatmap.ts`, `figures/oncoprint.ts`, `figures/dotplot.ts`.
- An app that draws the option of `workbenchChart` gets the name in the axis and in the pairs, and the outliers on the second x axis. An app that moves the outliers itself must stop that move with the new version.
