# view-look Specification

## Purpose

A person changes how the open chart looks, and the view keeps it. This capability says what a chart draws of the axes, the names, the look, and the hidden groups of a view, for the agent and for the app.

## ADDED Requirements

### Requirement: A chart of points draws the settings of its view

A volcano plot, an MA plot, and a scatter plot MUST draw the axes, the labels, and the look of the view, in the picture of the agent and in the plot of the app. A view that sets none of them MUST give the same chart as before. Each other type of chart MUST name the set members in `leftOut` and draw none of them.

#### Scenario: A bar chart with a limit

- **WHEN** a view of a bar chart sets the maximum of the y axis
- **THEN** the picture draws the whole axis, and `leftOut` holds `axes`

#### Scenario: A volcano plot with a limit

- **WHEN** a view of a volcano plot sets the x axis from -2 to 2
- **THEN** the axis ends at -2 and 2, and `leftOut` does not hold `axes`

### Requirement: The axes take the limits of the view

A limit MUST be in the numbers that the axis shows. A null limit MUST keep the end that the chart sets. The contract refuses a minimum that is not less than the maximum before the chart is made. When no point has a place inside the limits, the result MUST be a reason that names the axes with their limits, and nothing is drawn. An axis of categories has no numbers, and `leftOut` MUST then hold `axes`.

#### Scenario: One limit of an axis

- **WHEN** a view of a volcano plot sets only the maximum of the y axis to 10
- **THEN** the axis goes from 0 to 10

#### Scenario: Limits past the data

- **GIVEN** a scatter plot whose largest x value is 5
- **WHEN** the view sets the minimum of the x axis to 100
- **THEN** the result is a reason with the limit 100, and nothing is drawn

### Requirement: An axis takes the log scale of the view

`log` MUST draw a straight axis of numbers as a log axis, and it MUST change nothing on an axis that shows a logarithm already. The scale beside the chart of the app MUST be the drawn one. On a log axis, a point or a cut-off line at 0 or less MUST NOT draw, and a limit of 0 or less MUST count as null.

#### Scenario: A log axis over values of 0

- **GIVEN** a scatter plot with the x values 0, 1, and 100
- **WHEN** the view sets `log` for the x axis
- **THEN** the plot draws the points of 1 and 100, and the scale of the x axis is `log`

### Requirement: A hidden group leaves the plot and not the facts

The points and the names of a hidden group MUST NOT draw. The other groups MUST keep their colors, and the cut-off lines MUST stay. The legend of the picture MUST NOT name the hidden group. The facts MUST keep its count. A null in the list MUST hide the rows with no group. A hidden name that the chart does not have MUST change nothing. A chart whose groups are all hidden MUST draw with no point.

#### Scenario: The group with the lines is hidden

- **WHEN** a view of a volcano plot hides `Down`
- **THEN** the plot has no point of `Down`, the points of `Up` keep their color, each cut-off line draws, and the facts give the count of `Down`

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
