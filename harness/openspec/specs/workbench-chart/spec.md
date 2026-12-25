# workbench-chart Specification

## Purpose
An app draws the open plot with the builder of the harness, thus the person and the agent see the same rows, names, and counts. This capability gives the chart of a view in the form for a live plot.

## Requirements

### Requirement: The plot of the app is the chart of the agent

The harness MUST export a function that makes the chart of a view from the typed columns of its table and the size of the chart in pixels, with the labels of its axes, in a module that a browser can load. It MUST apply the filters of the view. Its facts MUST be equal to the facts that `draw_chart` gives for the same view and file, but a chart of another size can have no place for a name that the picture has, and the reverse. A view that `draw_chart` refuses for its columns, its values, its limits, or its filters MUST give the same reason.

#### Scenario: A volcano plot with a filter

- **GIVEN** a table of genes and a view with a volcano plot and a filter of the effect
- **WHEN** the app makes the chart, and the agent draws the same view
- **THEN** both have the same counts of the groups and the same named genes

#### Scenario: Each filter together leaves no row

- **WHEN** no row passes the filters of the view
- **THEN** the function gives the reason with the count of the rows of the file

#### Scenario: A small plot

- **GIVEN** a volcano plot with eight names at the size of the page
- **WHEN** the app makes it for a chart of 260 by 180 pixels
- **THEN** the facts hold only the names that draw at this size

### Requirement: The app draws the parts around the plot

The option MUST have no legend, no tooltip, no tool buttons, and no titles on the axes of its plot. The result MUST give the title of each axis, the color of each group as the agent sees it, the facts, and the thresholds that a volcano plot or an MA plot uses, also when the view sets none. The name of the series of a group MUST be the name of the group in the facts. A figure of more plots MUST keep the titles of its other plots on the option, because only the option can place them. Points that have their own colors MUST have no color of a group.

#### Scenario: A volcano plot with no thresholds

- **WHEN** the app makes a volcano plot of a view that sets no thresholds
- **THEN** the result gives the significance 0.05 and the effect 1, and the series have the names `Down`, `Up`, and `Below a threshold`

#### Scenario: A figure of more plots

- **WHEN** the app makes a GSEA plot, which has the ranked metric under the running score
- **THEN** the result gives the title of the running score, and the option keeps the title of the ranked metric

#### Scenario: A muted group before the others

- **GIVEN** a scatter plot whose first group is `Not significant`, which draws in gray
- **WHEN** the app makes the chart, and the agent draws the same view
- **THEN** each group has the same color in both

### Requirement: A place on the plot gives a value of the column

The result MUST say for each axis if a coordinate is the value of the column on a straight axis, the value on a log axis, or `-log10` of the value. It MUST give the height at which a p value of 0 draws, when the plot has one.

#### Scenario: A box on a volcano plot

- **WHEN** a person draws a box on a volcano plot from the height 2 to the height 5
- **THEN** the app can make the p values from 0.00001 to 0.01 from the scale of the y axis

### Requirement: A worker can send the chart

The result MUST be plain data, maps, and typed arrays, with no function in it.

#### Scenario: The table is in a worker of the app

- **WHEN** a worker makes the chart and sends it to the page
- **THEN** the page gets an equal chart

### Requirement: Each point and each mark finds its rows

For each layer whose items are rows, the result MUST give the place in the file of each point, in the order of the points. This holds for a point of a line and for a sample too. For each layer of bars, bins, boxes, or whiskers, the result MUST give the list of the places of each mark, in the order of the marks. The places of one mark MUST be in ascending order. A place MUST count the rows that a filter removed. Two rows with one name MUST stay apart. A row with no number for the mark belongs to no mark.

#### Scenario: Two points with one name

- **GIVEN** a table with two rows of the gene `TP53`, and a filter that removes a row before them
- **WHEN** the app reads the row of each of the two points
- **THEN** each point gives its own place in the file

#### Scenario: A p value of 0

- **GIVEN** a gene with a stored p value of 0, which the volcano plot draws as a triangle
- **WHEN** the app reads the row of the triangle
- **THEN** it gets the place of this gene

#### Scenario: The rows of a bin, a bar, and a box

- **GIVEN** a table with two groups, a row with no value, and a filter that removes a row
- **WHEN** the app reads the rows of each bin of a histogram, of each bar, and of each box
- **THEN** each row that passes the filter and has a value is in one mark, in ascending order, and no other row is in a mark

#### Scenario: A line whose rows are not in order

- **GIVEN** a table whose x values are not in order
- **WHEN** the app reads the row of each point of the line
- **THEN** each point gives the row with its x value and its y value

### Requirement: A layer of points is one list of numbers

A layer whose points have only a place and a name MUST be one flat list of numbers, and the runtime MUST draw it as one path from 2,000 points. A layer whose points have their own colors or sizes MUST keep them.

#### Scenario: A scatter plot of 200,000 rows

- **WHEN** the app makes a scatter plot of 200,000 rows
- **THEN** the option holds one flat list of 400,000 numbers, and the chart runtime draws it

#### Scenario: A scatter plot with a color for each point

- **WHEN** the view colors the points by a column of numbers
- **THEN** each point keeps its color

### Requirement: A bin gives the range of its values

For a histogram, the result MUST give for each bin the least and the greatest value in it, over each group. A bin with no value MUST give none. For a column of numbers, a filter of this range MUST keep exactly the rows of the bin.

#### Scenario: A value on the edge of two bins

- **GIVEN** a histogram of whole numbers, with values on the edges of its bins
- **WHEN** the app makes a filter from the range of each bin
- **THEN** each filter keeps the rows of its bin and no other row

### Requirement: Many points have one paint

A layer of 2,000 points or more MUST draw as one path in the picture of the agent and in the plot of the app, thus both have the same shades. The layers of a map of cells MUST count together. In a chart with more than 10,000 points, each layer MUST draw as one path. A layer whose points have their own colors or sizes MUST keep them.

#### Scenario: The same paint in the app and in the picture

- **GIVEN** a chart with 3,000 points in one layer
- **WHEN** the agent draws the view, and the app makes its plot
- **THEN** both draw the layer as one path, and with 1,000 points neither does

#### Scenario: Many small layers

- **GIVEN** a scatter plot with 12,000 points in 10 groups
- **WHEN** the agent draws the view, and the app makes its plot
- **THEN** both draw each group as one path
