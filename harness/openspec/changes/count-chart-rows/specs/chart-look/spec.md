## ADDED Requirements

### Requirement: Charts calculate counts when the view omits Value

A `bar`, `stacked-bar`, `normalized-bar`, or `lollipop` without `y`, or a `pie` or `heatmap` without `value`, MUST count filtered source rows. Bar charts count by category, pie charts by slice, heatmaps by cell, and lollipops by numeric position. A selected group column divides bars and lollipops by group. Stacked and normalized bars count by category and group, and normalized bars show shares within a category. Each repeated row contributes once.

#### Scenario: Repeated rows and blank cells

- **GIVEN** a view of each count chart with repeated categories or positions and rows with missing required cells
- **WHEN** the shared builder derives the chart
- **THEN** the chart shows the counts or shares of the usable rows
- **AND** `facts.counted.used` gives the number of source rows for the footer, and `facts.counted.leftOut` gives the number of filtered rows that lack a usable cell

#### Scenario: An empty group cell

- **GIVEN** a row with an empty group cell
- **WHEN** a stacked or normalized bar counts rows
- **THEN** the row contributes neither a part nor a row to the denominator
- **AND** in a bar or lollipop with an optional group it contributes to the unnamed group

#### Scenario: Labels and annotations across repeated rows

- **WHEN** repeated rows of a lollipop stem have different labels
- **THEN** the first nonempty label in file order names the stem
- **AND** a heatmap with conflicting annotation values for one column refuses, including a conflict within one counted cell

#### Scenario: Error limits and statistical test annotations

- **WHEN** a bar requests error limits or statistical test annotations without a Value column
- **THEN** the view refuses

#### Scenario: No usable rows

- **WHEN** every filtered row lacks a required category or a numeric position
- **THEN** the builder refuses the chart and gives the reason

#### Scenario: Numeric positions beside a nonnumeric cell

- **WHEN** a lollipop counts numeric positions in a column that also has a nonnumeric cell
- **THEN** it counts the numeric positions and includes the nonnumeric row in the count of skipped rows

#### Scenario: Row limit

- **WHEN** more than 200,000 rows pass the filters of a count chart
- **THEN** the builder refuses with the row limit
- **AND** at the limit the chart can draw when its aggregated marks fit

#### Scenario: A picture with many rows and few marks

- **WHEN** the agent draws a count chart from more source rows than its mark limit
- **THEN** the picture draws if its aggregated marks are within the limit

#### Scenario: Tool text budget

- **WHEN** the agent tools include the count chart and Kaplan-Meier schema descriptions
- **THEN** the combined tool text of `look` and `show` is at most 42,000 characters

#### Scenario: Supplied values

- **WHEN** a chart supplies its Value column
- **THEN** the chart draws the values under its existing rules

### Requirement: Kaplan-Meier time and event use different columns

A Kaplan-Meier view that calculates a curve MUST use different columns for `x` and `event`.

#### Scenario: One column serves as time and event

- **WHEN** a Kaplan-Meier view gives the same column for `x` and `event`
- **THEN** the builder refuses with the reason and draws no curve

### Requirement: The picture limit applies to aggregated marks

The agent picture MUST check the number of aggregated marks, and it MUST give a picture-limit refusal when the marks exceed its limit. The limit MUST NOT refuse a live view.

#### Scenario: More slices than the picture can show

- **WHEN** a counted pie has 5,001 categories
- **THEN** the picture returns a slice-limit refusal and the live view can draw
