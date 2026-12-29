## MODIFIED Requirements

### Requirement: render_chart writes an SVG file for a document

`render_chart` MUST render an ECharts option, to an SVG file at a journal column width. It MUST refuse a chart of more than 10,000 points.

#### Scenario: A bar chart at the double column

- **WHEN** a script renders a bar chart as `bars`
- **THEN** `derived/bars.svg` holds an SVG with the width `183mm`
