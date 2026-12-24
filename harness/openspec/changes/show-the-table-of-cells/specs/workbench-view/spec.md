# workbench-view

## ADDED Requirements

### Requirement: The view of cells holds a table beside the map

The view of cells MUST hold the form and the state of the table: the sort, the hidden columns, and the search. They MUST have the names, the values, and the defaults of the view of a table. A column of the table MUST be a column of the cells with that name, or the gene with that name when the cells have no such column.

#### Scenario: The table of the cells

- **WHEN** a view of cells has the form `both`, a sort by a column, a hidden column, and a search
- **THEN** the parse keeps each one, and the agent reads them

#### Scenario: An earlier view of cells

- **WHEN** a reader parses a view of cells with no form and no table
- **THEN** the form is null, and the sort, the hidden columns, and the search are empty

### Requirement: A filter of cells is a region of a map or a test of a column

A filter of cells MUST be a region of a named map, a test of a number, a range, a test of a text, a blank, or a set of values. A filter with no kind MUST be a region, and the parse MUST give its kind. A test MUST name a column in the same way as the table, thus it can name a gene. A list of rows and a region of two columns MUST be refused.

#### Scenario: A region and a column

- **GIVEN** a view of cells with a lasso on a UMAP, and a filter of the cells with at least 200 genes
- **WHEN** a reader parses it
- **THEN** the two filters stay in one list, and each one has its kind

#### Scenario: A list of rows

- **WHEN** a view of cells has a filter of the kind `rows`
- **THEN** the parse fails and names the kind

### Requirement: A selection of cells is a region or one row

The rule of a selection of cells MUST be a box, a lasso, or one row of the table by its place in the file and its name. A rule of a cell, of a column, or of values MUST be refused.

#### Scenario: One cell in the table

- **WHEN** a person selects one row of the table of the cells
- **THEN** the selection holds the place and the name of the row, and the parse keeps it

### Requirement: The limit keeps the open map of cells

Above the limit of a view, the check MUST remove the hidden columns and the names of the selection of a view of cells before it removes the open tab.

#### Scenario: A dataset with many hidden columns

- **GIVEN** a view of cells with 400 hidden columns of 40 characters
- **WHEN** the host checks it
- **THEN** the map and the filters stay, the hidden columns are gone, and `cut` says `the hidden columns: 0 of 400`

## MODIFIED Requirements

### Requirement: A short view is a complete view

A view of a file MUST name its path as an agent names it, and its version, or null when the host has none. Each member with a default MUST have the default null, false, or empty, thus a text can leave it out. The kind of a filter of a region of cells is the one exception, and its default is `region`.

#### Scenario: The shortest view of a table

- **WHEN** a reader parses a view that holds only the kind `table` and a path
- **THEN** the view is correct, and a null chart says that the app picks the chart from the columns
