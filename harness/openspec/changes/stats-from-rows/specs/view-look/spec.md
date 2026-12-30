## ADDED Requirements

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
