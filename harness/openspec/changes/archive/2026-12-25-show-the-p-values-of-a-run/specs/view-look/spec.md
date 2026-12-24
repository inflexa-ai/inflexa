## ADDED Requirements

### Requirement: A plot shows the p values of its tests

A box plot and a bar chart of means MUST draw a bracket over the two groups of each test, with the p value over it. The text MUST be `p` and the number as a forest plot prints it, for example `p 0.003`. A stored p value of 0 MUST print the bound under the least positive p value of the table, and never a bare zero. A bracket MUST start and end over the middle of its groups, over each value between them, and no two brackets MUST cover each other. A test with no p value, a test of a group that the plot does not show, and a test of a hidden group MUST draw nothing. A test of two values of X MUST draw nothing while the plot hides a group, because it read the rows of each group.


#### Scenario: Two conditions

- **GIVEN** a box plot of two conditions, and a table with one test of them and the p value 0.003
- **WHEN** the agent draws the view, and the app makes its plot
- **THEN** both have one bracket from the first box to the second one, with `p 0.003`

#### Scenario: Two groups in one category

- **GIVEN** a box plot with groups, and a test with a category
- **WHEN** the agent draws the view
- **THEN** the bracket goes from the box of the first group to the box of the second group in this category

#### Scenario: Tests that overlap

- **GIVEN** three conditions and a test of each pair
- **WHEN** the agent draws the view
- **THEN** each bracket has its own height, and no text covers another one

### Requirement: The brackets have their room

The axis of the values MUST make the room for the brackets, and a limit that the person set MUST stay. No bracket MUST draw when one of them passes such a limit, when the brackets take more than half of the plot, or when more than 200 tests are left. `leftOut` MUST then hold `tests`.

#### Scenario: A limit under the bracket

- **WHEN** the maximum of y is under the place of the bracket
- **THEN** the axis ends at the maximum, no p value draws, and `leftOut` holds `tests`

#### Scenario: A test of each pair of twelve conditions

- **WHEN** a table holds the 66 tests of twelve conditions
- **THEN** no p value draws, and `leftOut` holds `tests`

### Requirement: A p value is true for the drawn rows

Each filter of the view MUST also pick the tests, by the column with the same name. No p value MUST draw when a filter names a column that the table of tests does not have, when a filter names rows or a region, or when two tests are left for one pair. `leftOut` MUST then hold `tests`. It MUST also hold `tests` when each bar has one row, or when no test draws.

#### Scenario: The tests of one gene

- **GIVEN** a table of tests for 1,000 genes, and a filter of the gene `TP53`
- **WHEN** the agent draws the view
- **THEN** the bracket has the p value of `TP53`

#### Scenario: A sample that the person leaves out

- **WHEN** a filter of the view excludes one row
- **THEN** no p value draws, and `leftOut` holds `tests`

#### Scenario: No filter of the gene

- **GIVEN** a table of tests for 1,000 genes, and a view with no filter
- **WHEN** the agent draws the view
- **THEN** no p value draws, and `leftOut` holds `tests`

### Requirement: A wrong table of tests gives a reason

A table with no column of a name that the view gives MUST give a reason with this name. A p value under 0 or over 1, and a p value that is a text such as `<0.001`, MUST give a reason with the column and the value, and nothing is drawn. An empty cell and a word for a missing value, for example `NA`, MUST be a test with no p value.

#### Scenario: A column of logarithms

- **WHEN** the column of the p values holds 4.2
- **THEN** the result is a reason with the column and 4.2

#### Scenario: A p value that the test did not give

- **WHEN** a test has the p value `NA`, and another test has 0.02
- **THEN** the plot has one bracket, with `p 0.02`
