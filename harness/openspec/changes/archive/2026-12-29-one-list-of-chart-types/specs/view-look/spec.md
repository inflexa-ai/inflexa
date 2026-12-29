## MODIFIED Requirements

### Requirement: A chart draws the settings of its view

A volcano plot, an MA plot, and a scatter plot MUST draw the axes, the labels, and the look of the view, in the picture of the agent and in the plot of the app. A bar chart, a stacked bar, a normalized bar, a line chart, a histogram, and a box plot MUST draw the axes and the look, but the parts that the next requirement names. A view that sets none of them MUST give the chart of its type with no settings. Each other type of chart MUST name the set members in `leftOut` and draw none of them.

#### Scenario: A violin plot with a limit

- **WHEN** a view of a violin plot sets the maximum of the y axis
- **THEN** the picture draws the whole axis, and `leftOut` holds `axes`

#### Scenario: A volcano plot with a limit

- **WHEN** a view of a volcano plot sets the x axis from -2 to 2
- **THEN** the axis ends at -2 and 2, and `leftOut` does not hold `axes`

#### Scenario: A bar chart with a limit

- **WHEN** a view of a bar chart sets the maximum of the y axis
- **THEN** the axis ends at the maximum, and `leftOut` does not hold `axes`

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

## ADDED Requirements

### Requirement: A stacked bar draws the settings of a bar

A stacked bar and a normalized bar MUST draw the limits of the axis of their values, the hidden groups, and the look of the view, in the picture of the agent and in the live chart. A share of a normalized bar MUST be the share of all parts of its bar, also of the hidden ones. The limits MUST hold a bar by the sum of its parts, also of the hidden ones, thus a hidden part never turns a chart into a refusal.

#### Scenario: A share stays the share of the whole when a part is hidden

- **WHEN** a view of a normalized bar hides a group
- **THEN** its parts do not draw, each other part keeps its share, and `leftOut` is empty

#### Scenario: A hidden part and a limit of a stacked bar

- **WHEN** a view of a stacked bar hides a group and sets the maximum of y
- **THEN** both draw, and `leftOut` is empty
