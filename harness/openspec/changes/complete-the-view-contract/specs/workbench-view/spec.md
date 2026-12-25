# Spec Delta

## RENAMED Requirements

- FROM: `### Requirement: A filter of cells is a region of a map or a test of a column`
- TO: `### Requirement: A filter of cells is a region of a map, a test of a column, or a list of rows`
- FROM: `### Requirement: A selection of cells is a region or one row`
- TO: `### Requirement: A selection of cells is a region or rows`

## MODIFIED Requirements

### Requirement: A filter and a selection are rules

A filter MUST be a test of a number, a range, a test of a text, a blank, a set of values, a list of rows, or a region of two columns. A selection MUST be a rule: a box, a lasso of at most 64 corners, a range of one column, a row, a list of 1 to 100 rows, a cell, a column, or values of a column. Both ends of a range MUST be in it. A range and a set of values can also name one group of the chart: its column, and its value, or null for the rows with no group. Then only the rows of this group match. A rule or a filter that names no group MUST have no such member after the parse. A filter of a range MUST accept each member of the rule of a range, and each filter with `exclude` MUST remove exactly the rows that match. A selection MUST hold at most 50 names, and a count that is null until the app counted the rows.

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

#### Scenario: Rows that a person selects one after the other

- **WHEN** a person selects the rows 0 and 4 of a table
- **THEN** the selection holds the place and the name of each row, and a list of 101 rows is refused

#### Scenario: One segment of a bar

- **WHEN** a person selects the segment `treated` of the bar `day 3`
- **THEN** the selection holds the value of the bar, and the column and the value of the group

#### Scenario: Leave out one segment

- **GIVEN** a table with two arms on each day
- **WHEN** a person leaves out the arm `treated` of the range of days 3 to 5
- **THEN** one filter removes these rows, and it keeps the other arm of these days and the other days of this arm

### Requirement: The view of cells holds a table beside the map

The view of cells MUST hold the form and the state of the table: the sort, the hidden columns, and the search. They MUST have the names, the values, and the defaults of the view of a table. A column MUST be a column of the cells with that name, else the names of the cells, else the gene with that name. The names of the cells MUST have the name of the index in the file, or `cell` when the index has no name. Thus no column can name an index with no name when the cells have a column `cell`. The view MUST name the genes that the table shows as columns, at most 50, and none by default.

#### Scenario: The table of the cells

- **WHEN** a view of cells has the form `both`, a sort by a column, a hidden column, and a search
- **THEN** the parse keeps each one, and the agent reads them

#### Scenario: An earlier view of cells

- **WHEN** a reader parses a view of cells with no form and no table
- **THEN** the form is null, and the sort, the hidden columns, and the search are empty

#### Scenario: Two genes in the table

- **WHEN** a view of cells names the genes `ISG15` and `CXCL10` for its table
- **THEN** the parse keeps their order, and it refuses a list of 51 genes

### Requirement: A filter of cells is a region of a map, a test of a column, or a list of rows

A filter of cells MUST be a region of a named map, a test of a number, a range, a test of a text, a blank, a set of values, or a list of rows. A filter with no kind MUST be a region, and the parse MUST give its kind. A test MUST name a column in the same way as the table, thus it can name a gene. A list of rows MUST have the members of the filter of a table. A region of two columns MUST be refused.

#### Scenario: A region and a column

- **GIVEN** a view of cells with a lasso on a UMAP, and a filter of the cells with at least 200 genes
- **WHEN** a reader parses it
- **THEN** the two filters stay in one list, and each one has its kind

#### Scenario: A list of rows

- **WHEN** a person leaves out two selected rows of the table of the cells
- **THEN** the view holds one filter with the place and the name of each row, and the agent reads that the filter removes them

### Requirement: A selection of cells is a region or rows

The rule of a selection of cells MUST be a box, a lasso, one row of the table, or a list of 1 to 100 rows. A row has its place in the file and its name. A rule of a cell, of a column, or of values MUST be refused.

#### Scenario: One cell in the table

- **WHEN** a person selects one row of the table of the cells
- **THEN** the selection holds the place and the name of the row, and the parse keeps it

#### Scenario: More cells in the table

- **WHEN** a person selects two rows of the table of the cells
- **THEN** the selection holds the place and the name of each row

## ADDED Requirements

### Requirement: The view of a volume keeps the part that a person looks at

The view of a volume MUST hold a camera or null: the middle in mm of the shown plane, and a zoom over 0 in pixels of the screen for each mm. Null MUST be the whole slice. It MUST hold the count of the slice from 0, or null: along the shown plane from the right, the back, or the feet of the patient, or in the order of the series for tilted and uneven slices. A point in mm MUST win over the slice. With neither of them, the view shows the middle slice.

#### Scenario: A zoom into a slice

- **WHEN** a view of a volume holds a camera and the slice 12
- **THEN** the parse keeps the two, and it refuses a zoom of 0 and a slice under 0

#### Scenario: An earlier view of a volume

- **WHEN** a view of a volume holds neither of them
- **THEN** the camera and the slice are null

### Requirement: The view of a file keeps its settings

The view of a file MUST hold whether its code is hidden, false by default, and the size of its text: small, medium, large, or null for the size of the app.

#### Scenario: A notebook with no code

- **WHEN** a person hides the code of a notebook and sets a large text
- **THEN** the view holds the two, and a view with neither of them shows the code and has a null size

### Requirement: The view of a genome keeps its hidden tracks

The view of a genome MUST hold the kinds of tracks that a person hid: genes, coverage, reads, and variants. The list MUST be empty by default, and another kind MUST be refused.

#### Scenario: Two hidden tracks

- **WHEN** a person hides the reads and the variants
- **THEN** the view holds the two kinds
