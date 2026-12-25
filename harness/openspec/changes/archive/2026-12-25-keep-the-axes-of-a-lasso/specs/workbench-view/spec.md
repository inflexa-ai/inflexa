# Delta: workbench-view

## ADDED Requirements

### Requirement: A lasso over a table names its axes

A lasso in a selection or in a filter of a table MUST hold, for `x` and for `y`, the column, whether the axis draws the logarithm, and the value at whose place the axis draws a 0. The last one MUST be positive, or null when a 0 has no place. The defaults MUST be a linear axis and null. The corners MUST hold the numbers of the columns.

#### Scenario: A lasso with only the columns

- **WHEN** a view gives the two axes of a lasso with only their columns
- **THEN** the parse gives two linear axes and no place for a 0

#### Scenario: A place of 0 that a logarithm does not have

- **WHEN** a view gives an axis of a lasso the value 0 as the place of a 0
- **THEN** the parse fails and names the member

### Requirement: One test says which rows are in a lasso

The contract of the view MUST export one test for a lasso over a table, and each reader MUST count with it. The lines between the corners MUST be straight on the axes that the lasso names. On a logarithm, a 0 MUST take the place that the axis names. A 0 with no place, a negative value on a logarithm, and a missing value MUST be outside.

#### Scenario: A p value of 0

- **GIVEN** a lasso on a logarithm, around the place that its axis names for a 0
- **WHEN** a row has the p value 0
- **THEN** the row is in the lasso, and it is outside when the axis names no place

#### Scenario: A corner past the end of a logarithm

- **WHEN** a corner of a lasso on a logarithm is 0
- **THEN** the rows with the smallest p values are still in the lasso

## MODIFIED Requirements

### Requirement: The notes of a view are a closed list

Each note in `cut` MUST be one of the notes that the contract lists, and only a note about a list of names has a count. The list holds a note for each part that the limit removes, for an unsafe text, for an open tab that the host cannot read, for a chart that the agent drew in an earlier message, for the names of selected cells, and for earlier notes. Thus the files of the open tab decide each text of a view that names a file.

#### Scenario: A note with a count

- **WHEN** a message comes with the note `the names of the selection: 50 of 412`
- **THEN** the agent reads the note

#### Scenario: A selection of cells

- **WHEN** a message comes with the note `the names of the cells: the selection names their largest groups`
- **THEN** the agent reads the note
