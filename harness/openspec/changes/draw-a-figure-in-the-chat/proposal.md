# Proposal

## Why

The chat agent draws each chart from an ECharts option that it writes. A canonical figure of a field, for example a Kaplan-Meier curve with its risk table or a heatmap with its trees, needs renderers and layout rules that no model writes in an option. The report has these figures, and the chat cannot draw them.

## What Changes

- `draw_chart` takes an option (`spec`), as now, or a `figure`: a type, the CSV file, and the columns. The types are the heatmap with trees and annotation strips, the UpSet plot, the Kaplan-Meier curve with its risk table, the violin, the forest plot, and the dot plot. The figure code of the report draws them.
- The card of a figure is a presentation card of the kind `svg`. Its `markup` is the complete picture, and its new optional member `figure` holds the option, thus an app that knows the member draws the interactive chart. An app that does not know it shows the picture.
- A figure too large for an SVG holds its picture as one PNG in the SVG.

## Capabilities

### New Capabilities

### Modified Capabilities

- `chart-look`: `draw_chart` also draws a figure, and `show_user` shows it as an `svg` card.

## Impact

- `tools/display/draw-chart.ts`, `tools/display/show-user.ts`, the contract and the schema of the presentation part, and the conversation evals.
- Consumers of the part: the web clients take the new member later, from a release of the harness. The CLI opens the picture of an `svg` card as now.
- No new library, no migration, no change of a report.
