# Proposal

## Why

The chat draws six figures of a field with the code of the report. A volcano plot, a GSEA plot, and the other common figures of a paper are still an option that the model writes, although the report has a builder for each one. The scripts of the sandbox save their figures with no common size, font, or text that an editor can change, and journals ask for editable vector files at the width of a column.

## What Changes

- The `figure` of `draw_chart` also takes the types volcano, MA, Manhattan, QQ, PCA, ROC, GSEA, and Sankey, with the builders of the report.
- Each figure that takes a p value refuses a column with a value outside of 0 to 1, in the chat and in a report.
- A GSEA plot refuses more than 8 gene sets, and a Sankey diagram more than 12 categories or names that are too long, because the legend then takes the room of the plot.
- The omics skills state one style for the figure of a paper: a PDF and an SVG with editable text, 89 or 183 mm wide. **BREAKING** for the files of a step: a figure is no longer saved as a PNG and a PDF.
- The omics skills give a recipe for each of ten charts that no builder draws: the spatial map, the communication chord, the waterfall, the swimmer plot, the significance marks, the alluvial plot, the differential-abundance beeswarm, the network of enriched sets, the tree with annotation rings, and the SHAP beeswarm.

## Capabilities

### New Capabilities

- `paper-figure-style`: the style and the recipes that the skills give to an agent of the sandbox for the figure of a paper.

### Modified Capabilities

- `chart-look`: `draw_chart` draws eight more figure types.

## Impact

- `tools/display/draw-figure.ts`, the description of `draw_chart`, the JSON parts for the tests of the web clients, and the conversation evals.
- `skills/omics-general`.
- The web clients: the new types use no renderer name that the agreed contract does not cover, because a client compares the names of an option before it draws.
- No new package, no migration, and one visible change of a report: a figure with a wrong p column is refused.
