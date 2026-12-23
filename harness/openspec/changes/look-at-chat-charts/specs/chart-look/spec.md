# chart-look Specification

## ADDED Requirements

### Requirement: The chat agent draws a chart before it shows it

The chat agent MUST have the tool `draw_chart`, which takes a `title`, an ECharts option as `spec`, and an optional `dataPath`. The tool MUST give the picture of the chart to the model and a `chartId`. It MUST NOT emit a card. The picture MUST show the option after the layout rules of `echart-layout`.

#### Scenario: A chart draws

- **WHEN** the agent calls `draw_chart` with an option that holds its rows
- **THEN** the result holds a `chartId` and one PNG picture, and the turn emits no card

#### Scenario: A chart that does not draw

- **WHEN** the chart runtime refuses the option
- **THEN** the result holds the reason and no `chartId`

### Requirement: show_user shows only a drawn chart

`show_user` with `kind: "echart"` MUST take the `chartId` of a drawn chart of the same analysis, and it MUST take no option and no data path. The card MUST hold the title, the normalized option, and the data path of the drawn chart. An id that names no drawn chart MUST give `shown: false` with the reason `chart_not_drawn`, and no card.

#### Scenario: The agent shows the drawn chart

- **GIVEN** a chart that `draw_chart` drew
- **WHEN** the agent calls `show_user` with its `chartId`, also in another process
- **THEN** the turn emits one card with the title, the normalized option, and the data path of that chart

#### Scenario: An unknown chart

- **WHEN** the agent calls `show_user` with an id that `draw_chart` did not give in this analysis
- **THEN** the result is `shown: false` with the reason `chart_not_drawn`, and the turn emits no card

### Requirement: The look reads the rows of the data file

For a chart with a `dataPath`, `draw_chart` MUST read the CSV file through the read access of the session, and draw its rows as the source of the first dataset. The picture MUST take a maximum of 50,000 rows, and the result MUST say when the file has more. A file that the read refuses MUST give its reason and no `chartId`.

#### Scenario: A chart of a CSV file

- **GIVEN** a CSV file of the analysis
- **WHEN** the agent draws a chart with its path
- **THEN** the picture shows the rows of the file, and the stored chart holds the path and not the rows

#### Scenario: A file that does not exist

- **WHEN** the path names no file, or a file outside the view of the session
- **THEN** the result holds the reason and no `chartId`

### Requirement: The look names the missing columns

When an `encode` of a series names a column that the data does not have, the result of `draw_chart` MUST name the column and the columns of the data. The check covers an option with one dataset and no transform.

#### Scenario: A wrong column name

- **GIVEN** a dataset with the columns `gene` and `lfc`
- **WHEN** a series encodes `y: "log2fc"`
- **THEN** the result names `log2fc` as a missing column, and gives `gene` and `lfc` as the columns of the data
