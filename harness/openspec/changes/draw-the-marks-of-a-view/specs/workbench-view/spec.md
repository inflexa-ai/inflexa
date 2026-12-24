## MODIFIED Requirements

### Requirement: A filter and a selection are rules

A filter MUST be a test of a number, a range, a test of a text, a blank, a set of values, a list of rows, or a region of two columns. A selection MUST be a rule: a box, a lasso of at most 64 corners, a range of one column, a row, a cell, a column, or values of a column. A range MUST have the same members in a filter and in a selection, and both ends MUST be in it. A selection MUST hold at most 50 names, and a count that is null until the app counted the rows.

#### Scenario: A lasso around many points

- **GIVEN** a lasso around 20,000 points
- **WHEN** the app writes the selection
- **THEN** the view holds the corners, the count, and at most 50 names

#### Scenario: A bin that a person selects

- **GIVEN** a selection with the range 2 to 5 of the column `depth`
- **WHEN** the person keeps only the selection, and the app copies the rule into a filter
- **THEN** the parse accepts the filter, and it keeps the rows of the selection

#### Scenario: A range with its ends exchanged

- **WHEN** a selection has a range from 5 to 2
- **THEN** the parse fails and names the end

## ADDED Requirements

### Requirement: The view of a histogram and of samples

The histogram of a view MUST take an optional column of groups, and an optional arrangement that is `stacked` or `overlaid`. Its drawing gives an absent arrangement a meaning, and the parse MUST NOT add one. The look of a view of a table MUST hold `samples`, which is null, true, or false. An earlier view with none of them MUST stay correct, and its samples MUST be null.

#### Scenario: A histogram with groups

- **WHEN** a view has a histogram with a group and the arrangement `overlaid`
- **THEN** the parse keeps both

#### Scenario: An unknown arrangement

- **WHEN** a view has a histogram with the arrangement `beside`
- **THEN** the parse fails and names the member
