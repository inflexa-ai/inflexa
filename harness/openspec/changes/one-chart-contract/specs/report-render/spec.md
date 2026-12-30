## MODIFIED Requirements

### Requirement: The Kaplan-Meier figure
A `km` chart MUST draw the Kaplan-Meier figure of `survminer` and of the KMunicate study. The figure reads the `x` channel for the time, the `y` channel for the survival, and the statistics. It also reads the optional channels `group`, `low`, `high`, `censor`, and `risk`. The figure plots the survival of the table, and it fits no curve.

- Each group draws a step line in the color of the group. The line starts at 1 at time 0, and it holds its value until the next row.
- The band between `low` and `high` draws as a step band in the color of the group, under the line.
- Each row with a `censor` count above zero carries a thin upright tick on its curve.
- The number-at-risk table draws under the plot, with one row for each group. Each group name takes the color of its curve. The table prints one count at each tick of the time axis.
- A dashed gray line marks the survival 0.5 from time 0 to the largest median. A dashed drop line goes from 0.5 to the time axis at the median of each curve.
- The statistics print at the top right of the plot.
- The survival axis holds 0 to 1. Its title is the declared label of the column, then the name of a column with more than one word, then "Event-free probability". The time axis starts at 0 and ends at the last time of the table.
- The tick step of the time axis is the smallest nice step at or over one fifth of the last time. Thus the span from 0 to the last time holds five steps at most. A nice step is 1, 2, 2.5, or 5 times a power of ten. For example, a last time of 1,022 days gives the step 250 and the ticks 0, 250, 500, 750, and 1,000.
- The legend names each group at the top of the chart. A figure of one curve draws no legend.

The figure MUST refuse each of these faults, and the problem names the cause:

- a block with no `x` channel or no `y` channel
- a channel with a transform or an order
- a survival under 0 or over 1, because the axis holds 0 to 1
- a bound on the wrong side of its survival
- a survival that rises over the time of a group, for example a column of events.

The figure computes these summaries from the rows of one group:

- The number at risk at a tick: the `risk` value of the first row at or after the tick. Past the last row of the group, the count is 0.
- The median: the time of the first row whose survival is 0.5 or less. A curve that stays above 0.5 has no median and no drop line.

#### Scenario: Each group draws a step line from 1
- **WHEN** the caller derives a `km` chart whose first row of a group sits at time 5
- **THEN** the line of that group starts at time 0 at the survival 1, and it steps at each row

#### Scenario: The band draws as a step band
- **WHEN** the block names `low` and `high`
- **THEN** each group draws its band as two stacked step series in its color, and the band takes no legend entry of its own

#### Scenario: A censored row carries a tick
- **WHEN** a row holds a `censor` count of 3
- **THEN** a thin upright tick sits on the curve at the time and the survival of that row

#### Scenario: The risk table reads the counts at the axis ticks
- **WHEN** the time axis ticks at 0, 200, 400, 600, and 800, and the last row of a group sits at 765
- **THEN** the table row of that group prints the risk of the first row at or after each tick, and 0 at 800

#### Scenario: The median lines reach each curve that crosses 0.5
- **WHEN** one curve falls to 0.489 at time 426, and the other curve falls to 0.494 at time 270
- **THEN** a line at 0.5 runs from 0 to 426, and two drop lines sit at 270 and at 426

#### Scenario: The statistics print at the top right
- **WHEN** the block binds the statistic `Log-rank p` to a p-value cell that holds 0.00131
- **THEN** the top right of the plot prints `Log-rank p = 0.0013`

#### Scenario: A survival outside 0 to 1 refuses
- **WHEN** a row holds the survival 100
- **THEN** the render returns a `RenderProblem` that names the row, the value, and the survival column
