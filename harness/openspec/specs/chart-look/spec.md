# chart-look Specification

## Purpose
The chat agent sees each chart and each picture that it speaks about. `look` gives it the picture and the facts of a file, and the person gets nothing. `show` gives it the picture of each chart that it shows. A bounded worker draws each one.

## Requirements

### Requirement: A figure card is a complete picture for each client

The card of a figure MUST be a presentation part of the kind `svg`. Its `markup` MUST be the complete picture on a filled light ground, and it MUST load nothing from outside. The card MUST hold a `figure` with the name of the type, the option as JSON with its rows, and the size of its layout, when the size limits let it. The option MUST hold no title. A reader that finds a `figure` with a wrong shape MUST drop the `figure` and keep the part.

#### Scenario: A client that does not know the member

- **WHEN** a client reads the card of a figure and ignores `figure`
- **THEN** it has an `svg` card with the complete picture

#### Scenario: A figure with a wrong shape

- **WHEN** a part arrives with a `figure` that has no option
- **THEN** the parsed part has its markup and no `figure`

### Requirement: A large figure stays in the size limits

The `markup` MUST have at most 1,048,576 bytes of UTF-8, and the kept card at most 1,048,576 characters of JSON. A heatmap of more than 7,000 cells MUST draw its cells as one image with a `data:` URL, with the names, the strips, and the scale as they are. The image MUST hold each cell, and its colors have 255 steps of the scale. A matrix with a side of more than 16,000 cells MUST give a reason with this limit. When the SVG of the figure is still too large, the `markup` MUST be an SVG that holds the picture as one PNG with a `data:` URL. When no picture fits beside the option, the card MUST have the picture and no `figure`. When no picture fits, the tool MUST give a reason.

#### Scenario: A heatmap of 100 genes and 100 samples

- **WHEN** the agent draws it
- **THEN** the markup holds one PNG, and the card has its `figure`

#### Scenario: A heatmap of 200 genes and 100 samples

- **WHEN** the agent draws it
- **THEN** the markup holds one PNG, and the card has its `figure`

#### Scenario: A heatmap of 1,000 genes and 100 samples

- **WHEN** the agent draws it
- **THEN** the cells are one PNG, the names of the genes are text, and the card has the picture and no `figure`

### Requirement: Each figure of a field names its columns

Each of these types of a chart of a view MUST take the columns of its row, and no other column:

| Type | Necessary | Optional |
| --- | --- | --- |
| `volcano` | `x` the effect, `y` the p value | `label`, `thresholds`, and `group` or `color` |
| `ma` | `x` the mean, `y` the effect | `p`, `label`, `thresholds` |
| `manhattan` | `x` the cumulative position, `y` the p value, `group` the chromosome | `label` |
| `qq` | `p` the unadjusted p value, or `x` the expected `-log10(p)` and `y` the observed one | `low` and `high` together with finished coordinates |
| `pca` | `x` and `y`, the two components | `group`, `shape`, `label` |
| `roc` | `score` and `class` with a positive class value, or `x` the false positive rate and `y` the true positive rate | `group` for finished coordinates |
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

`look` and `show` MUST take a view of the kind `table`. They MUST draw each type of a chart of the view from the columns that the view names, and the figure MUST be the one that a report draws from the same rows and columns. They MUST draw only the rows that pass the filters of the view. The file can be CSV, TSV, MAF, JSON, or Parquet, of the analysis or of the project. A look at a view with no chart, a file that the read refuses, a column that the file does not have, and a view with no row left MUST each give a reason and no picture.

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

### Requirement: Charts calculate counts when the view omits Value

A `bar`, `stacked-bar`, `normalized-bar`, or `lollipop` without `y`, or a `pie` or `heatmap` without `value`, MUST count filtered source rows. Bar charts count by category, pie charts by slice, heatmaps by cell, and lollipops by numeric position. A selected group column divides bars and lollipops by group. Stacked and normalized bars count by category and group, and normalized bars show shares within a category. Each repeated row contributes once.

#### Scenario: Repeated rows and blank cells

- **GIVEN** a view of each count chart with repeated categories or positions and rows with missing required cells
- **WHEN** the shared builder derives the chart
- **THEN** the chart shows the counts or shares of the usable rows
- **AND** `facts.counted.used` gives the number of source rows for the footer, and `facts.counted.leftOut` gives the number of filtered rows that lack a usable cell

#### Scenario: An empty group cell

- **GIVEN** a row with an empty group cell
- **WHEN** a stacked or normalized bar counts rows
- **THEN** the row contributes neither a part nor a row to the denominator
- **AND** in a bar or lollipop with an optional group it contributes to the unnamed group

#### Scenario: Labels and annotations across repeated rows

- **WHEN** repeated rows of a lollipop stem have different labels
- **THEN** the first nonempty label in file order names the stem
- **AND** a heatmap with conflicting annotation values for one column refuses, including a conflict within one counted cell

#### Scenario: Error limits and statistical test annotations

- **WHEN** a bar requests error limits or statistical test annotations without a Value column
- **THEN** the view refuses

#### Scenario: No usable rows

- **WHEN** every filtered row lacks a required category or a numeric position
- **THEN** the builder refuses the chart and gives the reason

#### Scenario: Numeric positions beside a nonnumeric cell

- **WHEN** a lollipop counts numeric positions in a column that also has a nonnumeric cell
- **THEN** it counts the numeric positions and includes the nonnumeric row in the count of skipped rows

#### Scenario: Row limit

- **WHEN** more than 200,000 rows pass the filters of a count chart
- **THEN** the builder refuses with the row limit
- **AND** at the limit the chart can draw when its aggregated marks fit

#### Scenario: A picture with many rows and few marks

- **WHEN** the agent draws a count chart from more source rows than its mark limit
- **THEN** the picture draws if its aggregated marks are within the limit

#### Scenario: Tool text budget

- **WHEN** the agent tools include the count chart and Kaplan-Meier schema descriptions
- **THEN** the combined tool text of `look` and `show` is at most 42,000 characters

#### Scenario: Supplied values

- **WHEN** a chart supplies its Value column
- **THEN** the chart draws the values under its existing rules

### Requirement: A Kaplan-Meier chart calculates the curve from one row for each subject

A `km` chart MUST take either a finished curve in `y`, or the event of each subject in `event` with the values that mean that it occurred in `eventIs`. The harness MUST calculate the curve, thus an app and the picture of the agent show the same numbers. The curve MUST be the product limit of each group, and at one time the events come before the censored subjects. The limits MUST be the 95% log-log limits with the variance of Greenwood. The number at risk MUST count each subject with a time at or after the tick.

Each value of `event` that `eventIs` does not name is censored. A value of `eventIs` that the column does not hold MUST give a reason with the values of the column, and no picture. A row with no time, a time below 0, or no event MUST NOT count. The rows with no group MUST be a curve of their own, also beside a group that has the name of these rows. A group column with more than 1,000 groups MUST give a reason, and no picture. When `subject` names a column, a subject in more than one row MUST give a reason with the count of such subjects, and no picture. The reason MUST NOT hold an identifier of a subject.

The facts MUST give the method, the used rows of each group, the count of the used rows and of the rows that do not count, and the values that were read as censored. They MUST call the rows subjects only when `subject` names a different one in each used row. A filter MUST calculate the curve again.

#### Scenario: The published values of aml

- **WHEN** a view names the time, the event, and the group of the 23 patients of `aml`
- **THEN** the curve of the maintained group has the published values, for example 0.9091 at week 9 and 0.1841 at week 48

#### Scenario: A survival curve from one row for each patient

- **GIVEN** a CSV file with one row for each patient, and `OS_STATUS` with `0:LIVING` and `1:DECEASED`
- **WHEN** the agent draws a `km` with `event` and `eventIs`
- **THEN** the picture shows one curve for each group with the numbers at risk, and the facts name the method, 24 subjects, and the censored value `0:LIVING`

#### Scenario: A value that the column does not hold

- **WHEN** `eventIs` names `deceased`, and the column holds `Dead` and `Alive`
- **THEN** the reason names `deceased`, `Dead`, and `Alive`, and nothing is drawn

#### Scenario: A patient with more than one row

- **GIVEN** a clinical table that is joined to its mutations
- **WHEN** a view names the patient as the `subject`
- **THEN** the reason gives the count of the repeated subjects and the identifier of none, and nothing is drawn

#### Scenario: Rows that a curve cannot count

- **GIVEN** 5 rows, where one has no time, one has no event, and one has a time below 0
- **WHEN** the chart is derived
- **THEN** the facts give 2 used rows and 3 left out

#### Scenario: A curve that is flat at exactly 0.5

- **GIVEN** 20 subjects with an event at each time from 1 to 20
- **WHEN** the chart is derived
- **THEN** the median is 10.5, also when the product of the shares misses 0.5 by an error of the numbers

#### Scenario: Rows with no group beside a group with their name

- **GIVEN** rows with an empty group, and rows whose group is `No group`
- **WHEN** the chart is derived
- **THEN** the two are two curves with different names, and each one counts only its own rows

#### Scenario: A column with another value in each row as the group

- **WHEN** a view names a column with 1,001 values as the group
- **THEN** the reason names the column and the limit of 1,000 groups, and nothing is drawn

### Requirement: Kaplan-Meier time and event use different columns

A Kaplan-Meier view that calculates a curve MUST use different columns for `x` and `event`.

#### Scenario: One column serves as time and event

- **WHEN** a Kaplan-Meier view gives the same column for `x` and `event`
- **THEN** the builder refuses with the reason and draws no curve

### Requirement: A picture has limits, and the agent knows when there is none

A view MUST read at most 16 MiB and at most 500,000 cells in the columns that it uses. The table and the trees of a heatmap MUST share both limits, and a compressed file MUST count with its decompressed bytes. Above a limit, the result MUST name the limit and say that nothing was drawn. A reason MUST be short: it names at most 200 columns, and it says how many it leaves out. The reason for a compressed file MUST name the format of the file inside. A draw that passes the memory or the time of its worker MUST say that the chart has more marks than a picture can hold. An answer of the worker in another form MUST be a reason too. In each of these cases, the result MUST have no picture. A picture of more than 10,000 points MUST keep one point for each pixel and the points at the ends of each axis, also of a log axis. A layer whose points have their own colors or sizes MUST keep them. Each count MUST come from all rows.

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

### Requirement: The picture limit applies to aggregated marks

The agent picture MUST check the number of aggregated marks, and it MUST give a picture-limit refusal when the marks exceed its limit. The limit MUST NOT refuse a live view.

#### Scenario: More slices than the picture can show

- **WHEN** a counted pie has 5,001 categories
- **THEN** the picture returns a slice-limit refusal and the live view can draw

### Requirement: A look gives facts beside the picture

The result of a drawn view MUST have the member `facts`. Its `rows` give the count `file` of the whole file and the count `shown` after the filters. Its `groups` give the `name` and the `rows` of each group of the chart, at most 50, the largest first. Its `names` are the points that the picture names, at most 100. A name of more than 200 characters MUST be cut. Its `leftOut` names each of `axes`, `camera`, `labels`, `look`, and `selection` that the view sets and that the picture does not show. When a figure draws only a part of its table, for example an oncoprint of more genes than fit, its `cut` MUST say which part. When the picture prints only some of the names of a y axis or of a radar, `cut` MUST say so. The oncoprint of a view that names no genes MUST draw the most altered genes first, and a tie goes by the name, with the gene that has no name last. For more than 60 genes it MUST draw the first 30. An oncoprint that names 1 to 60 `genes` MUST draw these in their order.

The facts of an UpSet chart MUST hold `overlap`: the count of its `elements`, the count `shared` of the elements in more than one set, the count of its `intersections`, and the sets and the elements of the largest intersections of two sets or more, at most 10. The `groups` hold the size of each set.

#### Scenario: The overlap of an UpSet chart

- **GIVEN** 9 elements, of which 4 are in more than one set
- **WHEN** the agent draws the UpSet chart
- **THEN** `overlap` gives 9 elements and 4 shared ones, and it names the sets of each shared intersection

#### Scenario: The groups of a volcano plot

- **GIVEN** 3 genes up, 2 genes down, and 5 others after the filters
- **WHEN** the agent draws the volcano plot
- **THEN** the facts give the counts 3, 2, and 5, and the names of the labeled genes

#### Scenario: A picture with some of its names

- **WHEN** the agent draws a forest plot with 200 terms
- **THEN** `cut` says `the picture prints only some of the 200 names`

#### Scenario: An oncoprint of more genes than fit

- **GIVEN** a table with 1,611 genes and 193 samples
- **WHEN** the agent draws its oncoprint
- **THEN** the picture has the 30 genes with the most altered samples, the most altered first
- **AND** `cut` says `the 30 most altered of 1611 genes`

#### Scenario: An oncoprint of named genes

- **WHEN** the oncoprint of a view names three genes, and one of them has no alteration in the table
- **THEN** the picture has the three genes in their order, and the share of the absent one is 0
- **AND** each share counts each sample of the table

#### Scenario: A member that the picture leaves out

- **WHEN** a view sets the limits of an axis, and the picture does not draw them
- **THEN** `leftOut` holds `axes`

### Requirement: The data reader counts a cohort that is too large for the host

When an oncoprint of a text table or of a Parquet file has too many bytes or cells for the host, and the host has a data reader, `look` and `show` MUST ask it for the counts (`alterations`), and the chart MUST draw from them. The figure MUST draw from one structure for the rows and for the counts, thus both give the same picture. A refusal for another reason, another format, a view with a filter of single rows, and a view with a sheet MUST NOT ask. When the reader gives no counts, the reason MUST say why the host did not draw it and why the reader did not count it.

The answer is data from outside. An answer that does not fit together, or that does not fit the question, MUST give no picture. When the file changes before the picture goes out, the tools MUST give no picture.

#### Scenario: One picture for a small and a large table

- **GIVEN** a table, and the answer of the data reader about the same table
- **WHEN** the oncoprint draws from the rows, and then from the answer
- **THEN** the two options and the two facts are equal

#### Scenario: The most altered genes of a large table

- **GIVEN** counts of a table with 70 genes
- **WHEN** the oncoprint draws
- **THEN** it has the 30 genes with the most altered samples, a tie goes by the name, and `cut` gives the count of all genes

#### Scenario: A whole cohort of many samples

- **GIVEN** a `.maf` file with more cells than the host can hold
- **WHEN** the agent looks at its oncoprint
- **THEN** the reader gets one question with the filters of the view, and the facts have the count of all rows

#### Scenario: A workbook that is too large

- **GIVEN** a workbook that is too large for the host
- **WHEN** the agent looks at an oncoprint of its first sheet
- **THEN** the reader gets no question, and the reason is the one of the host

#### Scenario: An answer about other genes

- **WHEN** a view names two genes, and the answer has them in another order
- **THEN** no picture draws, and the reason says that the answer does not fit the question

#### Scenario: Another version of the file

- **WHEN** the file changes after the reader counted it
- **THEN** no picture goes out, and the agent can look again

#### Scenario: A data reader that does not count alterations

- **GIVEN** an older data reader
- **WHEN** the agent looks at the same file
- **THEN** no picture draws, and the reason names the limit of the host and the answer of the reader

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

### Requirement: The draw of a chart has a bound

`look` and `show` MUST make each chart in a decode worker: the option, the markup, and the picture. Thus the memory and the deadline of the worker bound each chart, and the host process does not block.

#### Scenario: A draw that passes the memory of its worker

- **WHEN** the draw of a chart passes the memory or the time of the decode worker
- **THEN** the result says that the chart has more marks than a picture can hold and what helps, and the host process continues

#### Scenario: A chart with more marks than a picture shows

- **WHEN** a chart whose rows are one mark each has more marks than its type can show, for example a forest plot of 12,000 terms
- **THEN** the result names the count of the marks, the count that a picture shows, and what helps: a filter, the top rows in a smaller table, or the table itself
- **AND** a chart with as many marks as its type can show draws, also with long names
- **AND** a client that has the file can still draw the chart

#### Scenario: A chart with too many groups

- **WHEN** a chart has more than 1,000 groups
- **THEN** the result names the count of the groups, the limit, and what helps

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

For a genome, a structure, and a document, `look` MUST give a reason. The same is true for a map of cells, an image with channels, and a scan when the host has no data reader. The reason MUST say that the agent did not see the file and cannot say what it shows, and that the person sees it with `show`. A picture file that the agent names as an image with channels MUST give a reason with the correct kind.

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

### Requirement: The agent looks at an image, a scan, and a map of cells

When the host has a data reader, `look` MUST draw an image with channels, a slide, one slice of a scan, and a map of cells. A member that the agent does not name MUST stay as the person has it when they have the file open, and else it MUST have the default of the app. The result MUST name what the picture shows: the image, its part, its channels with their colors and ranges, the slice with its place, its window, and the side of the patient at the left, or the map with its color. For an image, `fullPixelMicrometers` MUST be the size of a pixel of the full image as the reader gives it, at each zoom, and it MUST be `null` when the reader gives no size. `leftOut` MUST name each member that the view sets and the picture does not show. No picture has the saved regions of the file, thus each look MUST name `saved regions` in `leftOut` when the file has one and the view does not hide them. The folder of a 10x matrix is one file of cells. After the draw, a look MUST ask again for the right of the person to each file that the reader got, at the version that the reader got. The picture MUST go to the model and into the stored thread, and into no log and no error.

#### Scenario: An image as the app opens it

- **WHEN** the agent looks at an image with the channels `DAPI`, `PanCK`, and `CD8`
- **THEN** the picture has the three channels in the colors of the app, and the result has their ranges

#### Scenario: The size of a pixel is the one of the file

- **GIVEN** an image of 1,024 by 1,024 pixels, and a file that says 0.5 µm for a pixel
- **WHEN** the agent looks at the whole image, and then at a small part of it
- **THEN** `fullPixelMicrometers` is 0.5 in each result, also when the picture has fewer or more pixels than the part
- **AND** it is `null` for a file that gives no size, or sizes for the width and the height that differ

#### Scenario: One stain alone, zoomed in, over the open view

- **GIVEN** an open image with a range for `CD8`
- **WHEN** the agent names the channel `CD8` and a camera
- **THEN** the picture shows this part with this channel, in the range of the person

#### Scenario: The label of a slide

- **WHEN** the agent names the label of a slide as the image
- **THEN** the result is a reason with the images of the file, and no read asks for the label

#### Scenario: The folder of a series gives each of its slices to the reader

- **WHEN** the agent looks at the folder of a DICOM series
- **THEN** the reader gets each slice, and no other file of the folder

#### Scenario: The matrix folder of 10x

- **WHEN** the agent looks at the folder of a 10x matrix
- **THEN** the reader gets its three files, the matrix first, and the picture shows the cells

#### Scenario: A chart with saved regions

- **GIVEN** a table with a saved region
- **WHEN** the agent looks at a chart of it
- **THEN** `leftOut` holds `saved regions`, and it does not for a view that hides them, and not for a table with no region

#### Scenario: A gene on the cells of a filter

- **WHEN** a view of cells has a gene as its color, a filter of a column, and a filter of a region on the shown map
- **THEN** the picture has only the cells that pass, and the facts give their count

#### Scenario: A sample of a large file

- **WHEN** the file has 1,000,000 cells
- **THEN** the picture has at most 50,000 of them, and the result says that its counts are of a sample

#### Scenario: The person loses the right to one slice while the reader draws

- **WHEN** the person can read the folder of a series, and not one of its slices any more
- **THEN** the result is a reason, and it has no picture

#### Scenario: Another file at the path of a slice

- **WHEN** a slice has another version, or a folder is at its path, after the reader drew it
- **THEN** the result is a reason, and it has no picture

### Requirement: No photo of a slide label

A scanner can write the photo of the label of a slide as a file of its own, and the label can have the name of a patient. `look` and `measure_image` MUST NOT open a picture file whose name has the word `label`, `macro`, or `barcode`, when a slide file (SVS, NDPI, SCN, MRXS, CZI, or OME-TIFF) lies in the same folder. When the host does not list the whole folder, the file MUST count as one beside a slide. The reason MUST say that the file looks like such a photo and can hold data of a patient. `show` still gives the file to the person.

#### Scenario: The photo of a slide label beside its slide

- **WHEN** the agent looks at `S01_label.tif` or `S01-Macro.png`, and `S01.svs` lies beside it
- **THEN** the result is the reason, it has no picture, and no read of the file starts

#### Scenario: Another name, or no slide beside it

- **WHEN** the agent looks at `labels.ome.tif` or `overview.ome.tif` beside a slide, or at `label.ome.tif` in a folder with no slide
- **THEN** the agent sees the picture

### Requirement: No picture is no finding

When the data reader does not draw a file, `look` MUST say that the agent did not see it, with the reason. This is true for an older reader, a file that it does not open, a view that names what the file does not have, a condition that the picture cannot take, and an answer that is no PNG of at most 1,024 × 768 pixels and 3,750,000 bytes.

#### Scenario: A reader that does not draw

- **WHEN** the reader answers `bad_request` to the new read
- **THEN** the result says that the agent did not see the file and cannot say what it shows

#### Scenario: A view that the picture cannot have

- **WHEN** a filter is a region of another map than the shown one
- **THEN** the result is a reason with the names of the two maps, and it has no picture

### Requirement: The type of an answer tells its form

The answer of the data reader MUST be JSON with the type `application/json`, or the bytes of a read with the type `application/octet-stream`. An answer of another type, and an error with another type than `application/json`, MUST count as no answer. An answer above 6 MiB MUST stop the read, and it MUST count as too large.

#### Scenario: A page between the host and the reader

- **WHEN** a gateway answers with `text/html` and the text of a JSON error
- **THEN** the answer is `unavailable`

### Requirement: A view calculates ROC from scores and observed classes

The ROC view SHALL accept a score column, a class column, and the explicit value of the positive class. It SHALL calculate false and true positive rates and their trapezoidal area with higher scores treated as evidence of the positive class. It SHALL combine tied scores in one step and draw the area on the chart.

#### Scenario: ROC from a binary score table
- **WHEN** a view gives `score`, `class`, and `positive` and the complete rows have both classes
- **THEN** the curve contains (0, 0), one point per distinct score, and the endpoint (1, 1)
- **AND** the AUC and selected positive value are in the chart facts
- **AND** a numeric class such as 1 matches its numeric text value `positive: "1.0"`

#### Scenario: Positive class is ambiguous or absent
- **WHEN** the raw ROC view omits the positive value, uses the same column for score and class, or the complete rows do not contain the positive value and exactly one other class
- **THEN** the view gives a reason and draws no curve

### Requirement: A view calculates QQ from p values

A QQ view with a column of unadjusted `p` values SHALL pair the sorted finite p values strictly between 0 and 1 with expected uniform quantiles from R `ppoints`. It SHALL plot −log10 of each pair without a band. Each point SHALL select its source row. Plane selection applies to finished coordinates.

#### Scenario: QQ from an unsorted p column
- **WHEN** the filter keeps unsorted valid p values, including tied values, and unusable cells
- **THEN** each valid p value has one point, in rank order, with the expected quantile calculated from the number of valid values
- **AND** a point selects the source row of its observed p value, with ties in file order

#### Scenario: The sample size crosses ten
- **WHEN** the count of valid p values is at most 10
- **THEN** the plotting positions use the offset 3/8
- **AND** a larger sample uses the offset 1/2

#### Scenario: An invalid value among raw p values
- **WHEN** a matching row has a number under 0, over 1, or infinite in the selected p column
- **THEN** the view names the column and the value and refuses the plot

#### Scenario: A raw QQ plot is over the row limit
- **WHEN** more than 200,000 rows pass the view filters
- **THEN** the refusal directs the caller to compute quantiles over all rows under study and pass finished coordinates
- **AND** the refusal directs the caller to filter on p values only after the ranks are calculated

### Requirement: A view draws a line of means from repeated observations

A line with `aggregate: "mean"` SHALL draw the arithmetic mean of the numeric y values at each x in each group. X SHALL accept numeric or categorical values. The group is optional.

#### Scenario: Repeated x values in different groups
- **WHEN** groups have repeated measurements at the same x
- **THEN** each group has one mean point at that x
- **AND** the line retains its group selection
