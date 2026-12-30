## ADDED Requirements

### Requirement: A view calculates ROC from scores and observed classes

The ROC view SHALL accept a score column, a class column, and the explicit value of the positive class. It SHALL calculate false and true positive rates and their trapezoidal area with higher scores treated as evidence of the positive class. It SHALL combine tied scores in one step and draw the area on the chart.

#### Scenario: ROC from a binary score table
- **WHEN** a view gives `score`, `class`, and `positive` and the complete rows have both classes
- **THEN** the curve contains (0, 0), one point per distinct score, and the endpoint (1, 1)
- **AND** the AUC and selected positive value are in the chart facts
- **AND** a numeric class such as 1 matches its text value `positive: "1"`

#### Scenario: Positive class is ambiguous or absent
- **WHEN** the raw ROC view omits the positive value, uses the same column for score and class, or the complete rows do not contain the positive value and exactly one other class
- **THEN** the view gives a reason and draws no curve

### Requirement: A view calculates QQ from p values

A QQ view with a `p` column SHALL pair the sorted finite p values strictly between 0 and 1 with expected uniform quantiles from R `ppoints`. It SHALL plot −log10 of each pair without a band. Each point SHALL select its source row.

#### Scenario: QQ from an unsorted p column
- **WHEN** the filter keeps unsorted valid p values, including tied values, and unusable cells
- **THEN** each valid p value has one point, in rank order, with the expected quantile calculated from the number of valid values
- **AND** a point selects the source row of its observed p value, with ties in file order

#### Scenario: The sample size crosses ten
- **WHEN** the count of valid p values is at most 10
- **THEN** the plotting positions use the offset 3/8
- **AND** a larger sample uses the offset 1/2

### Requirement: A view draws a line of means from repeated observations

A line with `aggregate: "mean"` SHALL draw the arithmetic mean of the numeric y values at each x in each group. X SHALL accept numeric or categorical values. The group is optional.

#### Scenario: Repeated x values in different groups
- **WHEN** groups have repeated measurements at the same x
- **THEN** each group has one mean point at that x
- **AND** the line retains its group selection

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
