# view-look Specification

## Purpose
A person changes how the open chart looks, and the view keeps it. This capability says what a chart draws of the axes, the names, the look, and the hidden groups of a view, for the agent and for the app.

## Requirements

### Requirement: A chart draws the settings of its view

A chart MUST draw each setting that the table of the charts gives its type (`chart-settings`), in the picture of the agent and in the plot of the app. A view that sets none of them MUST give the chart of its type with no settings. A setting that the table does not give the type MUST change nothing, and `leftOut` MUST name its group. The text size of a chart that the harness draws whole MUST be the size of the texts of its picture, and the chart for the app MUST give that size as `textPx`.

A mark MUST end at the limits, and a head of a lollipop on a limit MUST draw whole. The size and the opacity of the points MUST change only what stands for a row, and never a tick, a gene, the lead variant of a locus plot, or a name. A hidden group MUST take its outline, its names, and its p values of 0 with it. A chosen name MUST stand beside the names that the figure writes itself, and a name that the figure writes already MUST draw one time. The names in the facts MUST be inside the limits.

#### Scenario: A chosen name beside the leads

- **WHEN** a view of a Manhattan plot names a point that is no lead
- **THEN** the plot has the name of the point and the names of the leads

#### Scenario: A hidden chromosome

- **WHEN** a person hides a chromosome with a p value of 0
- **THEN** the plot has no point, no p value of 0, and no lead name of it

#### Scenario: A violin plot with a limit

- **WHEN** a view of a violin plot sets the maximum of the y axis
- **THEN** the axis ends at the maximum, and `leftOut` does not hold `axes`

#### Scenario: A stored heatmap with a setting that it does not draw

- **WHEN** a stored view of a heatmap sets the opacity
- **THEN** the view opens as the heatmap with no setting, and `leftOut` holds `look`

#### Scenario: A volcano plot with a limit

- **WHEN** a view of a volcano plot sets the x axis from -2 to 2
- **THEN** the axis ends at -2 and 2, and `leftOut` does not hold `axes`

#### Scenario: A bar chart with a limit

- **WHEN** a view of a bar chart sets the maximum of the y axis
- **THEN** the axis ends at the maximum, and `leftOut` does not hold `axes`

### Requirement: The axes take the limits of the view

A limit MUST be in the numbers that the axis shows. A null limit MUST keep the end that the chart sets. The contract refuses a minimum that is not less than the maximum before the chart is made. When no point has a place inside the limits, the result MUST be a reason that names the axes with their limits, and nothing is drawn. An axis of categories has no numbers, and `leftOut` MUST then hold `axes`.

#### Scenario: One limit of an axis

- **WHEN** a view of a volcano plot sets only the maximum of the y axis to 10
- **THEN** the axis goes from 0 to 10

#### Scenario: Limits past the data

- **GIVEN** a scatter plot whose largest x value is 5
- **WHEN** the view sets the minimum of the x axis to 100
- **THEN** the result is a reason with the limit 100, and nothing is drawn

### Requirement: A chart of points draws the camera of the view

A volcano plot, an MA plot, a scatter plot, and an embedding MUST draw only the part of the camera of the view, in the picture of the agent and in the plot of the app. The ends of the camera MUST win over the limits of the axes. When the picture does not end where the camera ends, `leftOut` MUST hold `camera`: an axis of categories has no numbers, and a log axis has no place for an end at 0 or less. Each other type of chart MUST draw its whole plot, and `leftOut` MUST hold `camera`.

#### Scenario: A zoomed volcano plot

- **GIVEN** a view of a volcano plot with the x axis from -9 to 9
- **WHEN** its camera shows x from -2.5 to 2.5 and y from 0 to 10
- **THEN** the picture has the ends of the camera, and `leftOut` is empty

#### Scenario: A zoom beside each point

- **WHEN** no point is inside the camera
- **THEN** the result is a reason with the ends of the camera, and nothing is drawn

### Requirement: An axis takes the log scale of the view

`log` MUST draw a straight axis of numbers as a log axis, and it MUST change nothing on an axis that shows a logarithm already. The scale beside the chart of the app MUST be the drawn one. On a log axis, a point or a cut-off line at 0 or less MUST NOT draw, and a limit of 0 or less MUST count as null. When a log scale of the view leaves out points, the facts MUST give their count.

#### Scenario: A log axis over values of 0

- **GIVEN** a scatter plot with the x values 0, 1, and 100
- **WHEN** the view sets `log` for the x axis
- **THEN** the plot draws the points of 1 and 100, the scale of the x axis is `log`, and the facts say that one point has no place

### Requirement: A hidden group leaves the plot and not the facts

The points, the marks, the whiskers, the median lines, the samples, and the names of a hidden group MUST NOT draw. Two groups that have one name in the legend, for example `group_a` and `group a`, MUST stay apart. The other groups MUST keep their colors and their places, and the cut-off lines MUST stay. The legend of the picture MUST NOT name the hidden group. The facts MUST keep its count. A null in the list MUST hide the rows with no group. A hidden name that the chart does not have MUST change nothing. A chart whose groups are all hidden MUST draw with no point.

#### Scenario: The group with the lines is hidden

- **WHEN** a view of a volcano plot hides `Down`
- **THEN** the plot has no point of `Down`, the points of `Up` keep their color, each cut-off line draws, and the facts give the count of `Down`

#### Scenario: A hidden group of bars

- **GIVEN** a bar chart of means with two groups
- **WHEN** the view hides the first group
- **THEN** no bar, whisker, or sample of the group draws, and the second group keeps its color and its place beside the empty one

### Requirement: The look changes the points, the text, and the lines

The opacity and the radius MUST apply to each point of each group in the same way, also to the gray points and to the triangles of p = 0. A null MUST keep the value of the chart. A scatter plot with a column for the size MUST keep its sizes, and `leftOut` MUST then hold `look` when the view sets a radius. The text size MUST be 10, 12, or 15 pixels for the axes, the legend, and the names. A view can hide the lines of the grid, and the cut-off lines with their labels.

#### Scenario: Larger points with no lines

- **WHEN** a view of a volcano plot sets the radius 4 and hides the cut-off lines
- **THEN** each point is 8 pixels wide, no cut-off line draws, and the lines from the names to their points stay

### Requirement: A person chooses the names

The plot MUST name each chosen point first. A chosen point MUST be found by its row in the file, thus two rows with one name stay apart. When the file has another name in that row, the result MUST be the reason that a filter of rows gives. A chosen point that a filter, a limit, or a hidden group removes MUST have no name.

#### Scenario: A chosen gene that is not significant

- **GIVEN** a volcano plot and a gene below the threshold
- **WHEN** the view chooses this gene and the count 2
- **THEN** the plot names this gene and the 2 most significant genes, and the facts give the same 3 names

#### Scenario: The file changed

- **WHEN** a view chooses the row 3 as `TP53`, and the file has `MYC` there
- **THEN** the result is a reason with both names, and nothing is drawn

### Requirement: A person sets the count of the top names

After the chosen points, a volcano plot MUST name its most significant points up to the count of the view. A null count MUST be the count of the chart, and 0 MUST be no top name. An MA plot and a scatter plot have no top points, and `leftOut` MUST hold `labels` when the view sets a count over 0.

#### Scenario: No top name

- **WHEN** a view of a volcano plot chooses one gene and sets the count 0
- **THEN** the plot names only this gene

#### Scenario: A scatter plot with a count

- **WHEN** a view of a scatter plot sets the count 5
- **THEN** the plot names no point, and `leftOut` holds `labels`

### Requirement: No name lies on a name or on a line

A name MUST NOT cover another name, a cut-off line, or the label of a cut-off line, in the size of the chart for which it is placed. A name with no such place MUST NOT draw, and the facts MUST NOT hold it. This MUST hold for a volcano plot in a report too.

#### Scenario: Many genes near the cut-off lines

- **GIVEN** a volcano plot whose most significant genes lie together near a cut-off line
- **WHEN** the chart draws at the size of the page, and at a small and a large size of the app
- **THEN** no name covers another name or a line in the layout of the chart runtime

### Requirement: A type names the settings that it cannot draw

`leftOut` MUST hold `labels` when a view of a bar chart, a stacked bar, a normalized bar, a line chart, a histogram, or a box plot sets a label. It MUST hold `look` when the view sets a radius, or sets `samples` to true, and the chart draws no point for them. A view with `samples` false asks for no point, thus a type with no samples draws it whole. It MUST hold `axes` when the view sets an axis of categories, a log scale on an axis of a bar chart, a stacked bar, a normalized bar, or a histogram, or a log scale on a box plot that has a value at 0 or less. The other settings MUST then still draw.

#### Scenario: A histogram with a log scale and a limit

- **WHEN** a view of a histogram sets the log scale of x and the maximum of y
- **THEN** the y axis ends at the maximum, the x axis stays straight, and `leftOut` holds `axes`

#### Scenario: A box plot with a value of 0 on a log axis

- **GIVEN** a box plot with a value of 0
- **WHEN** the view sets the log scale of y
- **THEN** the axis stays straight, and `leftOut` holds `axes`

#### Scenario: A line with a radius

- **WHEN** a view of a line chart sets the radius and hides the grid
- **THEN** no line of the grid draws, and `leftOut` holds `look`

#### Scenario: A type with no samples

- **WHEN** a view of a line chart sets `samples` to true, and then to false
- **THEN** the first `leftOut` holds `look`, and the second one is empty

### Requirement: The limits of an axis hold a mark

When no mark is inside the limits, the result MUST be the reason that the axes of a chart of points give. A bin with no row is no mark. A line on a log axis MUST leave out its points at 0 or less, as a scatter plot does.

#### Scenario: Limits in an empty bin

- **GIVEN** a histogram with a bin that has no row
- **WHEN** the view sets the limits of x inside this bin
- **THEN** the result is the reason that no mark is inside the limits

### Requirement: A bar of more rows is their mean

In a view, when a bar has more than one row with a number, each bar of the chart MUST be the mean of its rows. Its whisker MUST go from one standard deviation under the mean to one over it, with the divisor n - 1. A bar with one row MUST have no whisker. The title of the axis MUST say that the bars are means with the standard deviation. When a mean or an end of a whisker is no finite number, the result MUST be a reason, and nothing is drawn.

#### Scenario: Three samples of one condition

- **GIVEN** a condition with the values 1, 2, and 6
- **WHEN** the agent draws the view of a bar chart
- **THEN** the bar ends at 3, the whisker goes from 0.354 to 5.646, and the title says mean and SD

### Requirement: A bar of one row is its cell

When each bar of a view has one row, the chart MUST be the bar chart of the cells. A view that names `low` and `high` for a bar with more than one row MUST give a reason, and nothing is drawn. A bar chart of a report MUST draw only the cells of its table.

#### Scenario: One row for each bar

- **WHEN** each category of the table has one row
- **THEN** the chart is equal to the bar chart of a report, and the title is the name of the column

#### Scenario: Limits for a bar of three rows

- **WHEN** a view names `low` and `high`, and a category has three rows
- **THEN** the result is a reason with the name of the category, and nothing is drawn

### Requirement: The bars take the sort of the view
The bars of a chart of the type `bar` MUST stand in the order of the rows. When the view has a sort by columns that the chart reads, the bars MUST take that order: a bar stands where the first of the rows that it draws stands. Texts MUST compare as in the table of an app, thus `Day 2` comes before `Day 10`. The sort MUST NOT change the color of a group or the rows of a bar. A bar with no value in the sorted column comes last. Where the chart draws the rows with no category, their bar comes after it.

#### Scenario: The top genes by their value
- **WHEN** a view of a bar chart over genes sorts by the value of the bars, the largest first
- **THEN** the axis lists the gene with the largest value first, in the app and in the picture of the agent

#### Scenario: A view with no sort
- **WHEN** a view of a bar chart has no sort
- **THEN** the axis lists the bars in the order of the rows, whatever their names and their values are

#### Scenario: A sort by a column that the chart does not read
- **WHEN** a view sorts by a column that is not in its chart
- **THEN** the bars keep the order of the rows

### Requirement: A person shows or hides the samples

A bar chart of means and a box plot MUST draw one point for each row over the marks when `samples` is true, and none when it is false. A null MUST draw them when each category, or each group in it, has at most 200 rows. A box plot with no samples MUST draw its outliers. The radius and the opacity of the look MUST apply to the samples.

#### Scenario: A large category

- **GIVEN** a box plot with a category of 201 rows
- **WHEN** the view sets `samples` to null, and then to true
- **THEN** the first chart has no sample, and the second one has a point for each row

#### Scenario: No samples

- **GIVEN** a box plot with a category of 10 rows, and one of them is an outlier
- **WHEN** the view sets `samples` to false
- **THEN** the plot draws the box and the outlier, and no other point

### Requirement: A histogram stacks or overlays its groups

A histogram of a view with groups MUST stack the groups in each bin, with the rows of no group as one of them, or draw them over each other from 0 when the arrangement is `overlaid`. The bins, the colors, and the legend MUST be the same in both. An absent arrangement MUST be `stacked`. A histogram of a report MUST be overlaid.

#### Scenario: Stacked groups

- **GIVEN** a bin with 3 rows of one group and 2 rows of the other
- **WHEN** a view draws the histogram with no arrangement
- **THEN** the bin is 5 high, and its two parts have the colors of their groups

#### Scenario: The histogram of a report

- **WHEN** a report draws a histogram with two groups, and a view draws the same columns with `overlaid`
- **THEN** both charts are equal

### Requirement: The histogram of a view has a limited count of bins

A histogram of a view MUST have at most 200 bins. A histogram whose rule gives fewer bins MUST keep its count. A histogram with more than 500 groups, where the rows of no group count as one, MUST give a reason, and nothing is drawn.

#### Scenario: One far value

- **GIVEN** 1,000 values between 0 and 1, and one value of 1,000,000
- **WHEN** a view draws the histogram
- **THEN** it has 200 bins, and the counts of the bins add up to 1,001

### Requirement: A plot shows the p values of its tests

A box plot and a bar chart of means MUST draw a bracket over the two groups of each test, with the p value over it. The text MUST be `p =` and the number as a forest plot prints it, for example `p = 0.003`. A stored p value of 0 MUST print the least positive p value of the table as its bound, for example `p < 0.0004`, and `p ≈ 0` when the table has none. A bracket MUST start and end over the middle of its groups, over each value between them, and no two brackets MUST cover each other. A test with no p value, a test of a group that the plot does not show, and a test of a hidden group MUST draw nothing. A test of two values of X MUST draw nothing while the plot hides a group, because it read the rows of each group.

#### Scenario: Two conditions

- **GIVEN** a box plot of two conditions, and a table with one test of them and the p value 0.003
- **WHEN** the agent draws the view, and the app makes its plot
- **THEN** both have one bracket from the first box to the second one, with `p = 0.003`

#### Scenario: Two groups in one category

- **GIVEN** a box plot with groups, and a test with a category
- **WHEN** the agent draws the view
- **THEN** the bracket goes from the box of the first group to the box of the second group in this category

#### Scenario: Tests that overlap

- **GIVEN** three conditions and a test of each pair
- **WHEN** the agent draws the view
- **THEN** each bracket has its own height, and no text covers another one

#### Scenario: A stored p value of 0

- **GIVEN** a table with the p values 0 and 0.0004
- **WHEN** the agent draws the view
- **THEN** the labels are `p < 0.0004` and `p = 0.0004`

### Requirement: The brackets have their room

The axis of the values MUST make the room for the brackets, and a limit that the person set MUST stay. No bracket MUST draw when one of them passes such a limit, when the brackets take more than half of the plot, or when more than 200 tests are left. `leftOut` MUST then hold `tests`.

#### Scenario: A limit under the bracket

- **WHEN** the maximum of y is under the place of the bracket
- **THEN** the axis ends at the maximum, no p value draws, and `leftOut` holds `tests`

#### Scenario: A test of each pair of twelve conditions

- **WHEN** a table holds the 66 tests of twelve conditions
- **THEN** no p value draws, and `leftOut` holds `tests`

### Requirement: A p value is true for the drawn rows

Each filter of the view MUST also pick the tests, by the column with the same name. No p value MUST draw when a filter names a column that the table of tests does not have, when a filter names rows or a region, or when two tests are left for one pair. `leftOut` MUST then hold `tests`. It MUST also hold `tests` when each bar has one row, or when no test draws.

#### Scenario: The tests of one gene

- **GIVEN** a table of tests for 1,000 genes, and a filter of the gene `TP53`
- **WHEN** the agent draws the view
- **THEN** the bracket has the p value of `TP53`

#### Scenario: A sample that the person leaves out

- **WHEN** a filter of the view excludes one row
- **THEN** no p value draws, and `leftOut` holds `tests`

#### Scenario: No filter of the gene

- **GIVEN** a table of tests for 1,000 genes, and a view with no filter
- **WHEN** the agent draws the view
- **THEN** no p value draws, and `leftOut` holds `tests`

### Requirement: A wrong table of tests gives a reason

A table with no column of a name that the view gives MUST give a reason with this name. A p value under 0 or over 1, and a p value that is a text such as `<0.001`, MUST give a reason with the column and the value, and nothing is drawn. An empty cell and a word for a missing value, for example `NA`, MUST be a test with no p value.

#### Scenario: A column of logarithms

- **WHEN** the column of the p values holds 4.2
- **THEN** the result is a reason with the column and 4.2

#### Scenario: A p value that the test did not give

- **WHEN** a test has the p value `NA`, and another test has 0.02
- **THEN** the plot has one bracket, with `p 0.02`

### Requirement: Many samples do not hide the marks

When a category of a box plot has more than 200 samples and the view shows them, the lines of each box MUST draw over the samples, and the box MUST have no fill. The whisker of a bar of means MUST draw over the samples. A box plot with fewer samples MUST be the box plot of a report.

#### Scenario: Many samples over a box and over a bar

- **GIVEN** a category of 3,000 rows
- **WHEN** a view shows the samples of a box plot, and of a bar chart of means
- **THEN** the box with its median and the whisker draw over the points

### Requirement: A stacked bar draws the settings of a bar

A stacked bar and a normalized bar MUST draw the limits of the axis of their values, the hidden groups, and the look of the view, in the picture of the agent and in the live chart. A share of a normalized bar MUST be the share of all parts of its bar, also of the hidden ones. The limits MUST hold a bar by the sum of its parts, also of the hidden ones, thus a hidden part never turns a chart into a refusal.

#### Scenario: A share stays the share of the whole when a part is hidden

- **WHEN** a view of a normalized bar hides a group
- **THEN** its parts do not draw, each other part keeps its share, and `leftOut` is empty

#### Scenario: A hidden part and a limit of a stacked bar

- **WHEN** a view of a stacked bar hides a group and sets the maximum of y
- **THEN** both draw, and `leftOut` is empty

### Requirement: A waterfall plot and a beeswarm draw their settings

A waterfall plot MUST draw the limits of its y axis, the hidden groups, the look, and the choice to hide the lines. A beeswarm MUST draw the limits of its x axis, the hidden groups, and the look. The lines of a waterfall plot MUST stay when a person hides a group. A network and a chord diagram MUST name each such setting as left out.

#### Scenario: The settings of a waterfall plot

- **WHEN** a person hides the group of the first bars
- **THEN** its bars go, and both lines stay

#### Scenario: The settings of a beeswarm

- **WHEN** a person hides a group, sets the size of the points, and sets the end of the x axis
- **THEN** the chart draws the three settings, and it names none as left out

### Requirement: A column of texts in a role of numbers gives a reason

When a role of the chart takes numbers and its column holds only texts, the result MUST be a reason with the role and the column, and nothing is drawn. A column with numbers and some texts MUST draw its numbers.

#### Scenario: A name as the height of a volcano plot

- **WHEN** a view of a volcano plot names a column of gene names as its p value
- **THEN** the result is a reason that names `y` and the column, and nothing is drawn

### Requirement: The agent draws named scientific tables

The agent SHALL draw a table view of GMT, BIOM 1.0 JSON, or FASTQ from the reader's typed rows, subject to the drawing budgets. The view SHALL select the first table when it has no sheet name. It SHALL page by the returned count until it has all the chart input and SHALL refuse an incomplete input or an input above the drawing budgets. A successful FASTQ chart SHALL give the additive facts field `readSample` with the reader's count and truncation flag.

#### Scenario: An UpSet plot of a GMT file
- **WHEN** the agent shows or looks at the Sets table with gene as the element and set as the group
- **THEN** it draws the intersections of the memberships from the data reader
- **AND** it preserves text identifiers such as `NA`

#### Scenario: A FASTQ sample in the assistant
- **WHEN** the agent draws a FASTQ table
- **THEN** its answer gives the sample count, truncation flag, and the optional quality position bound from the reader
- **AND** `show` puts the count in the chart card title and identifies a truncated sample as the first reads

#### Scenario: A FASTQ sample with one read length
- **WHEN** the agent draws a line chart of a Read length table with one row
- **THEN** the chart shows a marker at that length and count

#### Scenario: An invalid chart of an open file
- **WHEN** the agent shows a chart of an open scientific file and names an absent table or column
- **THEN** it refuses the chart and names the file and its valid tables or columns

#### Scenario: A drawing while the reader works
- **WHEN** a scientific chart awaits facts or rows from the data reader
- **THEN** an independent chart can draw before the reader answers

### Requirement: The chart facts state which rows contribute to a raw statistic

The workbench chart and the agent picture SHALL calculate statistics from rows that pass the view filters. Their optional `facts.statistics` SHALL have `kind: "roc" | "qq" | "line"`, `used`, and `leftOut`. With `kind: "roc"` it SHALL also have `positive` and `auc`. The counts are before axis limits and legend visibility.

#### Scenario: A filter changes the statistic
- **WHEN** a filter selects a subset that contains usable and unusable observations
- **THEN** the chart calculates from the usable observations in that subset
- **AND** the fact counts used and excluded rows in that subset

#### Scenario: A raw view has no usable rows or passes the row limit
- **WHEN** no matching row can contribute or more than 200,000 rows pass the filters
- **THEN** the view gives a reason and draws no chart

#### Scenario: A view supplies finished coordinates
- **WHEN** a ROC or QQ view supplies coordinates or a line omits `aggregate`
- **THEN** the view draws the supplied points with the existing rules

#### Scenario: An edit changes a calculated axis
- **WHEN** an edit changes the p column, the inputs of a raw ROC curve, or whether the line draws means
- **THEN** the view clears the previous limits and custom titles of the affected axes
