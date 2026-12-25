## ADDED Requirements

### Requirement: Many samples do not hide the marks

When a category of a box plot has more than 200 samples and the view shows them, the lines of each box MUST draw over the samples, and the box MUST have no fill. The whisker of a bar of means MUST draw over the samples. A box plot with fewer samples MUST be the box plot of a report.

#### Scenario: Many samples over a box and over a bar

- **GIVEN** a category of 3,000 rows
- **WHEN** a view shows the samples of a box plot, and of a bar chart of means
- **THEN** the box with its median and the whisker draw over the points

## MODIFIED Requirements

### Requirement: A plot shows the p values of its tests

A box plot and a bar chart of means MUST draw a bracket over the two groups of each test, with the p value over it. The text MUST be `p =` and the number as a forest plot prints it, for example `p = 0.003`. A stored p value of 0 MUST print the least positive p value of the table as its bound, for example `p < 0.0004`, and `p ≈ 0` when the table has none. A bracket MUST start and end over the middle of its groups, over each value between them, and no two brackets MUST cover each other. A test with no p value, a test of a group that the plot does not show, and a test of a hidden group MUST draw nothing. A test of two values of X MUST draw nothing while the plot hides a group, because it read the rows of each group.

#### Scenario: Two conditions

- **GIVEN** a box plot of two conditions, and a table with one test of them and the p value 0.003
- **WHEN** the agent draws the view, and the app makes its plot
- **THEN** both have one bracket from the first box to the second one, with `p = 0.003`

#### Scenario: Two groups in one category

- **GIVEN** a box plot with groups, and a test with a category
- **WHEN** the agent draws the view
- **THEN** the bracket goes from the box of the first group to the box of the second group in this category

#### Scenario: Tests that overlap

- **GIVEN** three conditions and a test of each pair
- **WHEN** the agent draws the view
- **THEN** each bracket has its own height, and no text covers another one

#### Scenario: A stored p value of 0

- **GIVEN** a table with the p values 0 and 0.0004
- **WHEN** the agent draws the view
- **THEN** the labels are `p < 0.0004` and `p = 0.0004`
