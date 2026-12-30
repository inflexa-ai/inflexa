## ADDED Requirements

### Requirement: A column of texts in a role of numbers gives a reason

When a role of the chart takes numbers and its column holds only texts, the result MUST be a reason with the role and the column, and nothing is drawn. A column with numbers and some texts MUST draw its numbers.

#### Scenario: A name as the height of a volcano plot

- **WHEN** a view of a volcano plot names a column of gene names as its p value
- **THEN** the result is a reason that names `y` and the column, and nothing is drawn

## MODIFIED Requirements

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

### Requirement: A waterfall plot and a beeswarm draw their settings

A waterfall plot MUST draw the limits of its y axis, the hidden groups, the look, and the choice to hide the lines. A beeswarm MUST draw the limits of its x axis, the hidden groups, and the look. The lines of a waterfall plot MUST stay when a person hides a group. A network and a chord diagram MUST name each such setting as left out.

#### Scenario: The settings of a waterfall plot

- **WHEN** a person hides the group of the first bars
- **THEN** its bars go, and both lines stay

#### Scenario: The settings of a beeswarm

- **WHEN** a person hides a group, sets the size of the points, and sets the end of the x axis
- **THEN** the chart draws the three settings, and it names none as left out
