# chart-look Specification

## REMOVED Requirements

### Requirement: The chat agent draws a canonical figure from a file

**Reason**: `draw_chart` takes a view of a table, which holds the same columns and also the filters of the person.
**Migration**: "The chat agent looks at a view of a table" replaces it.

## ADDED Requirements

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

A view MUST read at most 16 MiB and at most 500,000 cells in the columns that it uses. The table and the trees of a heatmap MUST share both limits, and a compressed file MUST count with its decompressed bytes. Above a limit, the result MUST name the limit and say that nothing was drawn. The reason for a compressed file MUST name the format of the file inside. A draw that passes the memory or the time of its worker MUST give this as the reason. An answer of the worker in another form MUST be a reason too. In each of these cases, the result MUST have no picture and no `chartId`. A picture of more than 10,000 points MUST keep one point for each pixel and the points at the ends of each axis, also of a log axis. A layer whose points have their own colors or sizes MUST keep them. Each count MUST come from all rows.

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

The result of a drawn view MUST have the member `facts`. Its `rows` give the count `file` of the whole file and the count `shown` after the filters. Its `groups` give the `name` and the `rows` of each group of the chart, at most 50, the largest first. Its `names` are the points that the picture names, at most 100. Its `leftOut` names each of `axes`, `labels`, `look`, and `selection` that the view sets and that the picture does not show.

#### Scenario: The groups of a volcano plot

- **GIVEN** 3 genes up, 2 genes down, and 5 others after the filters
- **WHEN** the agent draws the volcano plot
- **THEN** the facts give the counts 3, 2, and 5, and the names of the labeled genes

#### Scenario: A member that the picture leaves out

- **WHEN** a view sets the limits of an axis, and the picture does not draw them
- **THEN** `leftOut` holds `axes`
