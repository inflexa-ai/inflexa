# chart-look Specification

## Purpose
The chat agent looks at each chart before the person sees it. `draw_chart` draws the chart in a bounded worker and gives its picture to the model, and `show_user` shows only a chart that `draw_chart` drew.

## Requirements

### Requirement: The chat agent draws a chart before it shows it

The chat agent MUST have the tool `draw_chart`. It MUST take an optional `title` and exactly one of two forms: an ECharts option as the object `spec` with an optional `dataPath`, or a `figure`. The tool MUST give the picture of the chart to the model and a `chartId`. It MUST NOT emit a card. The picture of an option MUST show the option of the card, after the layout rules of `echart-layout` and with no other change of the layout.

#### Scenario: A chart draws

- **WHEN** the agent calls `draw_chart` with an option that holds its rows
- **THEN** the result holds a `chartId` and one PNG picture, and the turn emits no card

#### Scenario: Names that overlap in the card overlap in the picture

- **GIVEN** ten categories with long names on the x axis, and no rotation
- **WHEN** the agent draws the chart
- **THEN** the picture shows the names with no rotation, as the card does

#### Scenario: A chart that does not draw

- **WHEN** the chart runtime refuses the option
- **THEN** the result holds the reason and no `chartId`

#### Scenario: Two charts whose rows name their members in another order

- **WHEN** the agent draws two charts whose row objects hold equal members in a different order
- **THEN** each chart has its own `chartId`, because the order gives the columns

#### Scenario: Both forms in one call, or none

- **WHEN** a call gives a `spec` and a `figure`, or neither
- **THEN** the check of the input refuses it

### Requirement: A chart has a bounded draw

`draw_chart` MUST make each chart in a decode worker: the picture of an option, and the option, the markup, and the picture of a figure. Thus the memory and the deadline of the worker bound each chart, and the host process does not block. A chart whose JSON is longer than 1,048,576 characters MUST give the reason and no `chartId`, before the draw.

#### Scenario: A chart that is too long

- **WHEN** the agent calls `draw_chart` with an option over the limit
- **THEN** the result holds the reason, and the store holds no chart

#### Scenario: A draw that passes the memory of its worker

- **WHEN** the draw of an option passes the memory of the decode worker
- **THEN** the result holds the reason and no `chartId`, and the host process continues

#### Scenario: A figure of many marks does not stop the host

- **WHEN** the agent draws a forest plot of some thousand rows
- **THEN** the host process answers other requests during the draw

### Requirement: show_user shows only a drawn chart

`show_user` with `kind: "echart"` MUST take the `chartId` of a drawn chart of the same analysis, and it MUST take no option and no data path. The title is the one of the drawing, and a `title` of the `show_user` call has no effect on a chart. The card of an option MUST hold the title, the normalized option, and the data path of the drawn chart. The card of a figure MUST be the `svg` card that `draw_chart` made. An id that names no drawn chart MUST give `shown: false` with the reason `chart_not_drawn`, and no card.

#### Scenario: The agent shows the drawn chart

- **GIVEN** a chart that `draw_chart` drew
- **WHEN** the agent calls `show_user` with its `chartId`, also in another process
- **THEN** the turn emits one card with the title, the normalized option, and the data path of that chart

#### Scenario: The agent shows a drawn figure after its file changed

- **GIVEN** a figure that `draw_chart` drew, and a CSV file that changed after it
- **WHEN** the agent calls `show_user` with its `chartId`
- **THEN** the card holds the picture that the agent saw

#### Scenario: An unknown chart

- **WHEN** the agent calls `show_user` with an id that `draw_chart` did not give in this analysis
- **THEN** the result is `shown: false` with the reason `chart_not_drawn`, and the turn emits no card

### Requirement: The look reads the rows of the data file

For a chart with a `dataPath`, `draw_chart` MUST read the CSV file through the read access of the session, and draw its rows as the source of the first dataset. The picture MUST take a maximum of 20,000 rows, and the result MUST say when the file has more. A file that the read refuses MUST give its reason and no `chartId`.

#### Scenario: A chart of a CSV file

- **GIVEN** a CSV file of the analysis
- **WHEN** the agent draws a chart with its path
- **THEN** the picture shows the rows of the file, and the stored chart holds the path and not the rows

#### Scenario: A file that does not exist

- **WHEN** the path names no file, or a file outside the view of the session
- **THEN** the result holds the reason and no `chartId`

### Requirement: The look names the missing columns

When an `encode` of a series names a column that the data does not have, the result of `draw_chart` MUST name the column and the columns of the data, beside the picture and the `chartId`. The check covers an option with one dataset, whose rows come from the data file or from `dataset.source`. It does not cover a series with its own rows, its own dimensions, or `seriesLayoutBy: "row"`. An inline source with `sourceHeader: false` has no column names.

#### Scenario: A wrong column name

- **GIVEN** a dataset with the columns `gene` and `lfc`
- **WHEN** a series encodes `y: "log2fc"`
- **THEN** the result names `log2fc` as a missing column, gives `gene` and `lfc` as the columns of the data, and still holds the picture and a `chartId`

### Requirement: The chat agent draws a canonical figure from a file

The `figure` of `draw_chart` MUST name its type, the path of one CSV file, and the columns of the type. The types MUST be the heatmap, the UpSet plot, the Kaplan-Meier curve, the violin, the forest plot, the dot plot, the volcano plot, the MA plot, the Manhattan plot, the QQ plot, the PCA plot, the ROC curve, the GSEA plot, and the Sankey diagram. A volcano plot MUST take both of its thresholds or none, and an MA plot MUST take the threshold of significance alone. The figure MUST be the one that a report draws from the same rows and columns. Annotation strips and a tree for each axis are optional on a heatmap, and each tree has a CSV file of its own. A file that the read refuses, a column that the file does not have, a table with no row, and a table of more than 20,000 rows MUST each give a reason and no `chartId`.

#### Scenario: A survival curve with its risk table

- **GIVEN** a CSV file with the time, the survival, the arm, and the number at risk
- **WHEN** the agent draws the figure `km` with these columns
- **THEN** the picture shows one curve for each arm and the numbers at risk under the plot

#### Scenario: A wrong column

- **WHEN** a figure names a column that the file does not have
- **THEN** the result holds a reason that names the column, and no `chartId`

#### Scenario: A table with too many rows

- **WHEN** a figure names a file of 20,001 rows
- **THEN** the result holds the reason, and the figure is not drawn from a part of the rows

#### Scenario: A volcano plot of a whole transcriptome

- **GIVEN** a CSV file of 15,000 genes with the effect, the adjusted p value, and the name
- **WHEN** the agent draws the figure `volcano` with these columns
- **THEN** the picture shows the genes past the two thresholds in color, with the names of the most significant ones

#### Scenario: One threshold of a volcano plot

- **WHEN** a figure `volcano` gives the threshold of the effect and not the one of significance
- **THEN** the check of the input refuses the call

### Requirement: A figure card is a complete picture for each client

The card of a figure MUST be a presentation part of the kind `svg`. Its `markup` MUST be the complete picture on a filled light ground, and it MUST load nothing from outside. The card MUST hold a `figure` with the name of the type, the option as JSON with its rows, and the size of its layout, when the size limits let it. The option MUST hold no title. A reader that finds a `figure` with a wrong shape MUST drop the `figure` and keep the part.

#### Scenario: A client that does not know the member

- **WHEN** a client reads the card of a figure and ignores `figure`
- **THEN** it has an `svg` card with the complete picture

#### Scenario: A figure with a wrong shape

- **WHEN** a part arrives with a `figure` that has no option
- **THEN** the parsed part has its markup and no `figure`

### Requirement: A large figure stays in the size limits

The `markup` MUST have at most 1,048,576 bytes of UTF-8, and the kept card at most 1,048,576 characters of JSON. When the SVG of the figure is too large, the `markup` MUST be an SVG that holds the picture as one PNG with a `data:` URL. When no picture fits beside the option, the card MUST have the picture and no `figure`. When no picture fits, the tool MUST give a reason and no `chartId`.

#### Scenario: A heatmap of 100 genes and 100 samples

- **WHEN** the agent draws it
- **THEN** the markup holds one PNG, and the card has its `figure`

#### Scenario: A heatmap of 200 genes and 100 samples

- **WHEN** the agent draws it
- **THEN** the card has the picture and no `figure`

### Requirement: Each figure of a field names its columns

Each of these types of `draw_chart` MUST take the columns of its row, and no other column:

| Type | Necessary | Optional |
| --- | --- | --- |
| `volcano` | `x` the effect, `y` the p value | `label`, `thresholds` |
| `ma` | `x` the mean, `y` the effect | `p`, `label`, `thresholds` |
| `manhattan` | `x` the cumulative position, `y` the p value, `group` the chromosome | `label` |
| `qq` | `x` the expected `-log10(p)`, `y` the observed one | `low` and `high` together |
| `pca` | `x` and `y`, the two components | `group`, `shape`, `label` |
| `roc` | `x` the false positive rate, `y` the true positive rate | `group` |
| `gsea` | `x` the rank, `y` the running score, `hit` as 1 or 0, `metric` | `group` |
| `sankey` | `x` the source, `y` the target, `value` | `group` |

#### Scenario: A column that a figure does not read

- **WHEN** a figure `roc` gives a `label`
- **THEN** the check of the input refuses the call

### Requirement: A figure refuses a value that is no p value

A volcano plot, an MA plot, a Manhattan plot, a regional association plot, and a QQ plot that takes the logarithm itself MUST refuse a p column that holds a number under 0, a number over 1, or an infinite number, in the chat and in a report. The reason MUST name the column and the value, and it MUST say that the figure takes the p value itself and not its logarithm. A row with no number in the p column is not refused, because an analysis gives no p value to a gene that it filtered.

#### Scenario: A column of logarithms

- **WHEN** a figure `ma` names a column of `-log10(p)` values as its p value
- **THEN** the result holds the reason, and nothing is drawn

### Requirement: A figure refuses more categories than its legend shows

A GSEA plot of more than 8 gene sets, and a Sankey diagram of more than 12 categories of flows, MUST give a reason with the count and the limit, in the chat and in a report. A Sankey diagram whose names of the categories leave less than 30 percent of the height for the flows MUST give a reason too. The refusal of a cycle in a Sankey diagram MUST name at most 10 nodes and the count of the others.

#### Scenario: Too many gene sets

- **WHEN** a figure `gsea` names a file with 9 gene sets
- **THEN** the result holds the reason, and nothing is drawn

#### Scenario: Long names in the legend of a Sankey diagram

- **GIVEN** 12 categories of flows with names of 30 characters
- **WHEN** the figure is derived
- **THEN** the result holds the reason, and nothing is drawn
