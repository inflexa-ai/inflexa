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

`show_user` with `kind: "echart"` MUST take the `chartId` of a drawn chart of the same analysis, and it MUST take no option and no data path. The title is the one of the drawing, and a `title` of the `show_user` call has no effect on a chart. The card of an option MUST hold the title, the normalized option, and the data path of the drawn chart. The card of a figure MUST be the `svg` card that `draw_chart` made, with the drawn view as its live view. `show_user` MUST take the tab of the live view. For a message with a view, a tab for a chart with no view, and the tab `open` when the open tab does not show the table of the chart, MUST give no card, and the result MUST say why. An id that names no drawn chart, and a drawn view with a file that the person of the session cannot read, MUST give `shown: false` with the reason `chart_not_drawn`, and no card. `read_tool_output` MUST answer `not_found` for the id of a drawn chart, because it decides no file of the view. `draw_chart` MUST refuse a chart that passes the limit of the store with its view, and a view with a file that the person cannot read after the drawing.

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

#### Scenario: A drawn view opens beside the chat

- **GIVEN** a view that `draw_chart` drew
- **WHEN** the agent calls `show_user` with its `chartId` and the tab `new`
- **THEN** the card holds the picture and the live view with the canonical path of the table

#### Scenario: A tab for a chart of an option

- **GIVEN** a message from an app with views
- **WHEN** the agent gives a tab for a chart that it drew from an option
- **THEN** no card shows, and the result says that the chart has no view

#### Scenario: The person cannot read the file of a drawn chart

- **GIVEN** a view that `draw_chart` drew for one person
- **WHEN** the agent of a person with no right to its table calls `show_user` with its `chartId`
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
| `volcano` | `x` the effect, `y` the p value | `label`, `thresholds`, and `group` or `color` |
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

### Requirement: The chat agent looks at a view of a table

`draw_chart` MUST take a `view` of the kind `table`, in the form that a message carries. It MUST draw each type of a chart of the view from the columns that the view names, and the figure MUST be the one that a report draws from the same rows and columns. It MUST draw only the rows that pass the filters of the view. The file can be CSV, TSV, JSON, or Parquet, of the analysis or of the project. A view with no chart, a file that the read refuses, a column that the file does not have, and a view with no row left MUST each give a reason and no `chartId`.

#### Scenario: The view of a message

- **GIVEN** a message whose view shows a volcano plot of a Parquet file with a filter
- **WHEN** the agent gives this view to `draw_chart`
- **THEN** the picture shows the volcano plot of the rows that pass the filter

#### Scenario: A survival curve with its risk table

- **GIVEN** a CSV file with the time, the survival, the arm, and the number at risk
- **WHEN** the agent draws a view with the chart `km` and these columns
- **THEN** the picture shows one curve for each arm and the numbers at risk under the plot

#### Scenario: A wrong column

- **WHEN** a view names a column that the file does not have
- **THEN** the result holds a reason that names the column, and no `chartId`

#### Scenario: One threshold of a volcano plot

- **WHEN** a chart `volcano` gives the threshold of the effect and not the one of significance
- **THEN** the check of the input refuses the call

#### Scenario: Each filter together leaves no row

- **WHEN** no row passes the filters of the view
- **THEN** the result holds a reason with the count of the rows of the file, and no `chartId`

### Requirement: A picture has limits, and the agent knows when there is none

A view MUST read at most 16 MiB and at most 500,000 cells in the columns that it uses. The table and the trees of a heatmap MUST share both limits, and a compressed file MUST count with its decompressed bytes. Above a limit, the result MUST name the limit and say that nothing was drawn. A reason MUST be short: it names at most 200 columns, and it says how many it leaves out. The reason for a compressed file MUST name the format of the file inside. A draw that passes the memory or the time of its worker MUST give this as the reason. An answer of the worker in another form MUST be a reason too. In each of these cases, the result MUST have no picture and no `chartId`. A picture of more than 10,000 points MUST keep one point for each pixel and the points at the ends of each axis, also of a log axis. A layer whose points have their own colors or sizes MUST keep them. Each count MUST come from all rows.

#### Scenario: A volcano plot of 60,000 genes

- **GIVEN** a file of 60,000 genes with the effect, the adjusted p value, and the name
- **WHEN** the agent draws its volcano plot
- **THEN** the result has a picture, and the facts count each of the 60,000 genes

#### Scenario: A table over the limit

- **WHEN** a view uses 3 columns of a file with 200,000 rows
- **THEN** the result holds a reason with 600,000 and 500,000 cells, and it has no picture

#### Scenario: A heatmap whose files fit only one by one

- **GIVEN** a table of 9 MiB and a tree of 9 MiB
- **WHEN** the agent draws the heatmap with this tree
- **THEN** the result holds a reason with the limit of 16 MiB for the files together, and it has no picture

### Requirement: A look gives facts beside the picture

The result of a drawn view MUST have the member `facts`. Its `rows` give the count `file` of the whole file and the count `shown` after the filters. Its `groups` give the `name` and the `rows` of each group of the chart, at most 50, the largest first. Its `names` are the points that the picture names, at most 100. A name of more than 200 characters MUST be cut. Its `leftOut` names each of `axes`, `camera`, `labels`, `look`, and `selection` that the view sets and that the picture does not show.

#### Scenario: The groups of a volcano plot

- **GIVEN** 3 genes up, 2 genes down, and 5 others after the filters
- **WHEN** the agent draws the volcano plot
- **THEN** the facts give the counts 3, 2, and 5, and the names of the labeled genes

#### Scenario: A member that the picture leaves out

- **WHEN** a view sets the limits of an axis, and the picture does not draw them
- **THEN** `leftOut` holds `axes`

### Requirement: A volcano plot takes its colors from a column

A volcano plot of a view MUST color its points by the values of `group`, or by the numbers of `color`. With neither, its colors MUST show the change. The two together MUST be refused. The cut-off lines and the named genes MUST be the same for each color. A gene with a p value of 0 MUST have the color that its row gives.

#### Scenario: Colors by a category

- **GIVEN** a table of genes with a column `process`
- **WHEN** a view gives a volcano plot the group `process`
- **THEN** each process has one color, and the names and the lines are the ones of the plot with no group

#### Scenario: Colors by a number

- **GIVEN** a gene with a p value of 0 and the largest mean of the table
- **WHEN** a view gives a volcano plot the color `mean`
- **THEN** the scale ends at this mean, and the triangle of the gene has its color

#### Scenario: A hidden category

- **WHEN** a view hides one value of the group column
- **THEN** no point and no triangle of this value draws, and the other values keep their colors

#### Scenario: A column with a value for each gene

- **WHEN** the group column of a volcano plot has more than 500 values
- **THEN** the result is a reason with the count and the limit, and nothing is drawn

### Requirement: A volcano plot shows the genes with no group

A gene with no value in the group column, and a gene with no number in the color column, MUST draw in gray under the others and MUST keep its name. A value `ns`, `n.s.`, or `not significant` of the group column, in any case, MUST draw in the same gray, as on a scatter plot. The facts MUST give the count of each value of the group column in the shown rows.

#### Scenario: A gene with no group and a gene with no number

- **GIVEN** a gene with an empty cell in the column `process` and in the column `mean`
- **WHEN** a volcano plot colors by `process`, and then by `mean`
- **THEN** the gene draws in gray in each of them

### Requirement: A color column holds numbers

A chart whose color column has no number in the rows that give a point MUST give a reason that names the column, in the chat and in a report.

#### Scenario: A color column of texts

- **WHEN** a scatter plot or a volcano plot takes its color from a column of texts
- **THEN** the result is a reason that names the column, and nothing is drawn

### Requirement: The cut-off of the effect can be 0

The cut-off of the effect of a volcano plot of a view MUST be 0 or more. At 0, the plot MUST draw one line at 0, and each significant gene with an effect that is not 0 MUST be up or down.

#### Scenario: No cut-off of the effect

- **WHEN** a view sets the cut-off of the effect to 0
- **THEN** a significant gene with the effect 0.1 is up, the plot has one line at 0, and a cut-off under 0 is refused
