## MODIFIED Requirements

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

## ADDED Requirements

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
