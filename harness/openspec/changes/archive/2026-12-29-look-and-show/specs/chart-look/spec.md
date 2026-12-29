## ADDED Requirements

### Requirement: The draw of a chart has a bound

`look` and `show` MUST make each chart in a decode worker: the option, the markup, and the picture. Thus the memory and the deadline of the worker bound each chart, and the host process does not block.

#### Scenario: A draw that passes the memory of its worker

- **WHEN** the draw of a chart passes the memory of the decode worker
- **THEN** the result holds the reason, and the host process continues

#### Scenario: A figure of many marks does not stop the host

- **WHEN** the agent draws a forest plot of some thousand rows
- **THEN** the host process answers other requests during the draw

### Requirement: The agent sees a picture that a run made

`look` MUST take a file of the format PNG, JPEG, GIF, or SVG as a view of the kind `file`, and it MUST give the picture to the model. The picture MUST have at most 1,568 pixels on its longer side and at most 3,750,000 bytes, the limit of a model provider. A picture with more bytes MUST get smaller. For a bitmap, the result MUST give its own size in pixels. The host MUST read at most 16 MiB of the file, and it MUST read it only after the drawing got its slot (`host-memory-bounds`). A decode worker MUST draw it, because the bytes are not trusted. A file that does not decode, that shows nothing, or that is over the limit, MUST give a reason.

#### Scenario: A figure of a step

- **WHEN** the agent looks at a PNG of 3,000 by 2,000 pixels
- **THEN** the model gets a picture of 1,568 pixels in width, and the result gives 3,000 and 2,000

#### Scenario: A picture with more bytes than a model takes

- **WHEN** the agent looks at a photo whose PNG of 1,568 pixels holds 8 MB
- **THEN** the model gets a smaller picture of at most 3,750,000 bytes

#### Scenario: A PNG that is cut

- **WHEN** the agent looks at a PNG whose second half is missing
- **THEN** the result holds a reason, and it has no picture

### Requirement: A look says when only the app can draw a file

For a map of cells, an image with channels, a scan, a genome, a structure, and a document, `look` MUST give a reason that says that `show` works.

#### Scenario: A genome

- **WHEN** the agent looks at a genome
- **THEN** the result holds the reason, and it has no picture

### Requirement: A shown chart gives its picture to the agent

`show` MUST draw each chart of a table before a card goes out, and it MUST give the picture and the facts to the agent. A chart that cannot draw MUST be refused with its reason. There is one exception: when the person has the file open and only a limit of the picture stops it, the card MUST go out with the live view, because the app draws the file, and the result MUST say why the agent got no picture.

#### Scenario: A chart with no look before it

- **WHEN** the agent shows a volcano plot
- **THEN** the turn emits one card with the picture and the live view, and the agent gets the same picture with its facts

#### Scenario: An open table over the limit

- **GIVEN** an open table with more cells than a picture takes
- **WHEN** the agent changes the color of its chart
- **THEN** the card has the live view, and the result says why there is no picture

## MODIFIED Requirements

### Requirement: A large figure stays in the size limits

The `markup` MUST have at most 1,048,576 bytes of UTF-8, and the kept card at most 1,048,576 characters of JSON. When the SVG of the figure is too large, the `markup` MUST be an SVG that holds the picture as one PNG with a `data:` URL. When no picture fits beside the option, the card MUST have the picture and no `figure`. When no picture fits, the tool MUST give a reason.

#### Scenario: A heatmap of 100 genes and 100 samples

- **WHEN** the agent draws it
- **THEN** the markup holds one PNG, and the card has its `figure`

#### Scenario: A heatmap of 200 genes and 100 samples

- **WHEN** the agent draws it
- **THEN** the card has the picture and no `figure`

### Requirement: Each figure of a field names its columns

Each of these types of a chart of a view MUST take the columns of its row, and no other column:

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

### Requirement: The chat agent looks at a view of a table

`look` and `show` MUST take a view of the kind `table`. They MUST draw each type of a chart of the view from the columns that the view names, and the figure MUST be the one that a report draws from the same rows and columns. They MUST draw only the rows that pass the filters of the view. The file can be CSV, TSV, JSON, or Parquet, of the analysis or of the project. A look at a view with no chart, a file that the read refuses, a column that the file does not have, and a view with no row left MUST each give a reason and no picture.

#### Scenario: The view of a message

- **GIVEN** a message whose view shows a volcano plot of a Parquet file with a filter
- **WHEN** the agent looks at the file of this view
- **THEN** the picture shows the volcano plot of the rows that pass the filter

#### Scenario: A survival curve with its risk table

- **GIVEN** a CSV file with the time, the survival, the arm, and the number at risk
- **WHEN** the agent draws a view with the chart `km` and these columns
- **THEN** the picture shows one curve for each arm and the numbers at risk under the plot

#### Scenario: A wrong column

- **WHEN** a view names a column that the file does not have
- **THEN** the result holds a reason that names the column, and no picture

#### Scenario: One threshold of a volcano plot

- **WHEN** a chart `volcano` gives the threshold of the effect and not the one of significance
- **THEN** the check of the input refuses the call

#### Scenario: Each filter together leaves no row

- **WHEN** no row passes the filters of the view
- **THEN** the result holds a reason with the count of the rows of the file, and no picture

### Requirement: A picture has limits, and the agent knows when there is none

A view MUST read at most 16 MiB and at most 500,000 cells in the columns that it uses. The table and the trees of a heatmap MUST share both limits, and a compressed file MUST count with its decompressed bytes. Above a limit, the result MUST name the limit and say that nothing was drawn. A reason MUST be short: it names at most 200 columns, and it says how many it leaves out. The reason for a compressed file MUST name the format of the file inside. A draw that passes the memory or the time of its worker MUST give this as the reason. An answer of the worker in another form MUST be a reason too. In each of these cases, the result MUST have no picture. A picture of more than 10,000 points MUST keep one point for each pixel and the points at the ends of each axis, also of a log axis. A layer whose points have their own colors or sizes MUST keep them. Each count MUST come from all rows.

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

The result of a drawn view MUST have the member `facts`. Its `rows` give the count `file` of the whole file and the count `shown` after the filters. Its `groups` give the `name` and the `rows` of each group of the chart, at most 50, the largest first. Its `names` are the points that the picture names, at most 100. A name of more than 200 characters MUST be cut. Its `leftOut` names each of `axes`, `camera`, `labels`, `look`, and `selection` that the view sets and that the picture does not show. When a figure draws only a part of its table, for example an oncoprint of more genes than fit, its `cut` MUST say which part.

#### Scenario: The groups of a volcano plot

- **GIVEN** 3 genes up, 2 genes down, and 5 others after the filters
- **WHEN** the agent draws the volcano plot
- **THEN** the facts give the counts 3, 2, and 5, and the names of the labeled genes

#### Scenario: An oncoprint of more genes than fit

- **GIVEN** a table with 1,611 genes and 193 samples
- **WHEN** the agent draws its oncoprint
- **THEN** `cut` says `the 518 most altered of 1611 genes`

#### Scenario: A member that the picture leaves out

- **WHEN** a view sets the limits of an axis, and the picture does not draw them
- **THEN** `leftOut` holds `axes`

## REMOVED Requirements

### Requirement: A chart has a bounded draw
**Reason**: The free option goes, and with it the limit of its JSON. The rule is "The draw of a chart has a bound".
**Migration**: None.

### Requirement: The chat agent draws a chart before it shows it
**Reason**: `look` and `show` replace the tools `draw_chart`, `show_user`, `show_file`, and `show_plan`. `show` draws a chart itself.
**Migration**: A few numbers go into a small table with `run_script`. Another type of chart is a file that `render_chart` writes. A stored card of an old tool stays readable.

### Requirement: show_user shows only a drawn chart
**Reason**: No chart is kept between two calls, because `show` draws the chart that it shows.
**Migration**: A stored card of an old tool stays readable.

### Requirement: The look reads the rows of the data file
**Reason**: The free option goes with `draw_chart`, thus it has no data path.
**Migration**: A stored card of an old tool stays readable.

### Requirement: The look names the missing columns
**Reason**: The free option goes with `draw_chart`. A view that names a missing column is refused with the columns of the file.
**Migration**: None.
