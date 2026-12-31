# workbench-chart Specification

## Purpose
An app draws the open plot with the builder of the harness, thus the person and the agent see the same rows, names, and counts. This capability gives the chart of a view in the form for a live plot.

## Requirements

### Requirement: The plot of the app is the chart of the agent

The harness MUST export a function that makes the chart of a view from the typed columns of its table and the size of the chart in pixels, with the labels of its axes, in a module that a browser can load. It MUST apply the filters of the view. Its facts MUST be equal to the facts that `look` gives for the same view and file, but a chart of another size can have no place for a name that the picture has, and the reverse. A view that `look` refuses for invalid columns, values, filters, or a shared input limit MUST give the same reason.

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

### Requirement: Each count mark finds its source rows

Each mark of a chart that counts filtered rows MUST give the places of all its contributing rows in ascending order.

#### Scenario: Count mark after a filter

- **GIVEN** repeated rows for a mark and a filter that skips an earlier row
- **WHEN** the workbench reads the row list of the count mark
- **THEN** it gets the original file position of each contributing row

#### Scenario: A person presses a count mark

- **WHEN** a person presses a bar, a slice, or a cell that counts rows
- **THEN** the selection uses the category in `values` and the second category in `group` when present

#### Scenario: A person presses a count stem

- **WHEN** a person presses a counted lollipop stem
- **THEN** the selection uses a range for a numeric Position column or the original values for a text Position column, with the optional Color group
- **AND** if the stem combines color aliases at one original position, the selection uses the original colors as `values` and the position as `group`
- **AND** if one rule cannot select exactly the source rows, the mark still gives its source rows and has no press rule
- **AND** an area selection for a numeric Position column uses the position axis
- **AND** a text Position column gives no area selection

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

### Requirement: Parts, slices, polygons, and lollipops find their rows

Each part of a stacked or a normalized bar, each slice of a pie, and each polygon of a radar MUST give the list of the places of its rows. Each lollipop head with a supplied value and each variant of a locus plot MUST give its place. A row with no number, a slice of 0, and a part of a bar whose total is 0 MUST be in no mark.

#### Scenario: The rows of the parts of a stacked bar

- **GIVEN** a table with a filter that removes its first row, and a part with no number
- **WHEN** the app reads the rows of each part
- **THEN** each part gives the place of its row in the file, and the part with no number gives none

#### Scenario: The rows of a polygon of a radar

- **WHEN** the app reads the rows of a polygon
- **THEN** it gets the places of the rows of its corners, in ascending order

#### Scenario: The slices of a pie and of a donut

- **WHEN** a view of a pie sets `donut`
- **THEN** the slices, their rows, and their colors stay, and the pie has a hole

#### Scenario: The row of the head of a lollipop

- **GIVEN** a lollipop with a supplied Value, which draws its largest value first
- **WHEN** the app reads the row of a head
- **THEN** it gets the place of the mutation of this head

### Requirement: The new marks have their colors and their scale

The result MUST give the color of each part, slice, and polygon by the name of its group in the facts, and the color of each class of an oncoprint by its name in the legend. The y axis of a locus plot MUST have the scale `neg_log10`.

#### Scenario: A place on a locus plot is a p value

- **WHEN** the app reads the scale of the y axis of a locus plot
- **THEN** it is `neg_log10`

#### Scenario: The classes of an oncoprint have their colors

- **WHEN** the app makes an oncoprint with two classes
- **THEN** the result gives the color of each class, as the agent sees it

### Requirement: A figure of mutations has a limited count of classes

An oncoprint and a lollipop MUST refuse more than 50 classes with the count, because each class is one layer over the whole plot. The same limit MUST hold for the values of each track of an oncoprint.

#### Scenario: A class for each row

- **WHEN** the column of the classes of an oncoprint or of a lollipop holds 51 classes
- **THEN** nothing draws, and the reason names the 51 classes

### Requirement: The marks of relations and of trials find their rows

Each bar of a waterfall plot MUST give the list of the places of its rows. Each period and each event of a swimmer plot, and each point of a beeswarm, MUST give its place. Each node of a network and each sector of a chord diagram MUST give each row that names it.

#### Scenario: Periods and events find their rows

- **GIVEN** a filter that removes the first row of the file
- **WHEN** the app reads the rows of the periods and of the events
- **THEN** each one gives the place of its row in the file

### Requirement: A link finds its rows

For a network and for a chord diagram, the derived chart and the live chart MUST give the rows of each link by the number that the chart runtime gives to the link. Each other type MUST give none. The derived chart MUST give the places in the shown rows, and the live chart the places in the file.

#### Scenario: The rows of a node and of an edge

- **GIVEN** a pair of proteins that the table lists in both directions
- **WHEN** the app reads the rows of the edge
- **THEN** it gets both rows, and each of the two nodes gives them too

### Requirement: An app finds the parts of an UpSet chart by their names

The option of an UpSet chart MUST have the series `intersections`, `sets`, `absent`, `joins`, and `members`. The data of `intersections` and of `sets` MUST be the sizes in the order of the bars. The data of `members` MUST be one pair for each dark dot: the place of its intersection, and the place of its set. The second y axis MUST hold the names of the sets in the order of their rows. Thus an app can light up and select an intersection with no second calculation of the figure.

#### Scenario: The names that an app reads from the option

- **WHEN** an app draws an UpSet chart of four sets
- **THEN** it finds each series by its id, and each dark dot names its intersection and its set

### Requirement: The colors of nodes and of sectors

The live chart MUST give the color of each category of a network by its name in the legend, and the color of each sector of a chord diagram by the name of the sector.

#### Scenario: The colors of the sectors

- **WHEN** the app reads the colors of a chord diagram with three sectors
- **THEN** it gets one color for each of the three names
