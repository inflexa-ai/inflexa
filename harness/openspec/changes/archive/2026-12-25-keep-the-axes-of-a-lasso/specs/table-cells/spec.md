# Delta: table-cells

## MODIFIED Requirements

### Requirement: The filters of a view decide its rows

A row MUST show when it passes each filter of the view. A row with a missing cell MUST NOT pass a filter of a number, a range, a text, a set, or a region, and it MUST pass the filter `blank`. A filter with `exclude` MUST remove the rows that match and keep each other row. A range and a box MUST include their ends, by one exported rule. A range has two ends, and a filter with one end is a test of a number. A lasso MUST keep the same rows on each chart and on each axis of the view.

#### Scenario: A filter that leaves rows out

- **GIVEN** 5 cells, of which 2 have the group `NK` and 1 has no group
- **WHEN** a view excludes the group `NK`
- **THEN** 3 cells show

#### Scenario: A value at the end of a range

- **GIVEN** the values 0.05, 0.1, and 0.3
- **WHEN** a view keeps the range from 0.05 to 0.3
- **THEN** the 3 values show

#### Scenario: A lasso on a volcano plot

- **GIVEN** a gene whose place is inside the lasso on the drawn plot and outside of it on the scale of the p values
- **WHEN** a view keeps only the rows in the lasso
- **THEN** the gene shows

#### Scenario: The axes change after the lasso

- **GIVEN** a view that keeps the rows of a lasso from a volcano plot
- **WHEN** the person changes the chart to a scatter plot with linear axes
- **THEN** the same rows show
