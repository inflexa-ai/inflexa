# Proposal

## Why

A volcano plot draws the genes that go up in vermilion, the ones that go down in blue, and the others in gray. A chart that groups by a column with the same three values takes its colors from the order of the rows. Thus `Up` is blue in one chart, vermilion in the next one, and green in a third one, and `Not changed` is never gray. A box chart and a histogram also give `not_significant` a color of the palette, against the rule of the null category.

## What Changes

- A group column whose values name a change (`Up`, `Down`, `Not changed`, and their usual forms) gets the colors of the plain volcano plot, on each chart that splits its rows by a group: a bar, a stacked bar, a normalized bar, a line, a scatter, a histogram, a box, a violin, a radar, a composition, a volcano, and an embedding.
- The groups of such a column stand in the order up, down, not changed. The groups of an embedding keep their turns.
- The whole file decides if a column is such a column, thus a filter changes no color.
- A box chart and a histogram draw the null category of any other group column in gray, as each other chart does.
- A browser can import the rule from `@inflexa-ai/harness/report-render/change-column`.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `report-render`: the colors and the order of the groups of a change column.

## Impact

- `harness/src/report-render/`: the new module `change-column.ts`, `chart.ts`, `figures/common.ts`, `figures/volcano.ts`, `figures/embedding.ts`, `figures/pca.ts`, `derive-view.ts`.
- An app that draws the option of `workbenchChart` gets the colors and the order with no change of its own. An app with its own copy of the rule can import this one.
