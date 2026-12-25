# table-cells Specification

## Purpose
One rule says what a cell of a table is and which rows a view shows. The harness and each web client obey it, thus both count the same rows.

## Requirements

### Requirement: One rule decides what a cell is

The harness MUST export one reader of a text cell, in a module that a browser can load. The reader MUST obey these rules:

- An empty text, `NA`, `NaN`, `nan`, `N/A`, `NULL`, and `null` are missing.
- A decimal numeral is a number, with an optional sign, fraction, and exponent, and with spaces around it.
- `Inf`, `inf`, and `Infinity`, with an optional minus sign, are infinite numbers.
- A numeral with a leading zero before another digit, and an integer over 2^53, are text.
- A numeral that is not zero and that a double cannot hold is the smallest double with its sign.
- Each other text is text.

A column MUST be a column of numbers when each cell that is not missing is a number, and else a column of text.

#### Scenario: An odd file

- **GIVEN** a file with identifiers such as `007`, an effect column with `NA` and `-Inf`, and a p column with `1e-400`
- **WHEN** the harness reads the cells
- **THEN** the identifiers stay text, `NA` is missing, `-Inf` is an infinite number, and `1e-400` is a number over 0

### Requirement: A value of a file with types keeps its type

The harness MUST export one reader of a value of a file with types, in the same module. There, a text stays text, an integer over 2^53 is text, an infinite number is a number, and `NaN` and null are missing. A number of a JSON file is the double that a JSON parser gives.

#### Scenario: A Parquet file with long identifiers

- **GIVEN** a Parquet file with the integer 9007199254740993 and an infinite effect
- **WHEN** a view keeps the row of this identifier, or the rows with an effect over 1,000
- **THEN** the row shows in each case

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

### Requirement: A filter that does not fit the file gives a reason

A filter that names a row by its place MUST give a reason when the label column of the chart has another name there. A chart with no label column has no name to compare, thus only a place past the end of the file gives a reason. A filter that asks for a number in a column of text, or for a text in a column of numbers, MUST give a reason too.

#### Scenario: The file has other rows now

- **WHEN** a view keeps the row 12 with the name `TP53`, and the row 12 of the file is `MYC`
- **THEN** the result holds a reason that names both, and nothing is drawn
