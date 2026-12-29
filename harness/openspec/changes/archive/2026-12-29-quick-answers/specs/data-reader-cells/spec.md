## ADDED Requirements

### Requirement: An answer over groups of cells

The read `aggregate` SHALL give, for each group of a column, the count of the cells that pass each filter. For each asked column of values and each asked feature, it SHALL give the count of the cells with a number, the sum of the numbers, and the count of the numbers above 0. An answer in one part SHALL also give the smallest number, the median, and the largest one. It SHALL go over all cells of the file, and it SHALL NOT use the sample.

#### Scenario: Genes by cell type
- **WHEN** a client asks for two genes by the column of the cell types
- **THEN** each group has its count, and the count, the sum, and the count above 0 of each gene are equal to the ones that AnnData gives

#### Scenario: More cells than the limit of a page
- **WHEN** a file has 1,220,178 cells and a client asks for the count of each group
- **THEN** the counts add up to 1,220,178

#### Scenario: A cell with no number
- **WHEN** a column has no number for some cells
- **THEN** these cells are in the count of the group, and not in the count of the column

### Requirement: The groups of an answer

With no column of groups, the answer SHALL have one group. The cells with no group SHALL be a group with the name null. A group with no cell SHALL NOT be in the answer. A name of a column SHALL win over a feature with the same name.

#### Scenario: Cells with no type
- **WHEN** some cells have no cell type and a client asks for the count of each type
- **THEN** the answer has a group with the name null and the count of these cells

#### Scenario: No column of groups
- **WHEN** a client asks with no column of groups
- **THEN** the answer has one group with all cells that pass

### Requirement: The filters of a view of cells

`aggregate` SHALL take the filters of a view of cells: a region of a map, a box or a free shape on two columns or features, a set, a range, a condition of a number or of a text, and blank. It SHALL keep the same cells as the page keeps for the same filters. A cell with no value SHALL pass only `blank`, and `exclude` SHALL take out the cells that pass. A filter that the reader does not know, and a condition that does not fit the kind of its column, SHALL be refused with `bad_request`.

#### Scenario: A gate on two columns
- **GIVEN** a box or a free shape on two columns or features, with a linear axis or a logarithm
- **WHEN** a client asks how many cells are in it
- **THEN** the answer counts the cells that the same shape of a table keeps, and a cell with a missing number is in no shape

#### Scenario: A stored number of 32 bits
- **WHEN** a file stores 0.1 with 32 bits, and a filter asks for the numbers equal to 0.1
- **THEN** no cell passes, as on the page

#### Scenario: A wrong filter beside one that keeps no cell
- **WHEN** one filter keeps no cell, and another one asks a gene for a text
- **THEN** the answer is `bad_request`

#### Scenario: The circled cells
- **WHEN** the filter is a free shape on a map
- **THEN** the answer counts each cell of the file inside of the shape, and no other one

#### Scenario: The cells outside of a set
- **WHEN** a filter excludes one cell type
- **THEN** the cells with no cell type stay

#### Scenario: A filter that the reader does not know
- **WHEN** a client sends a filter of another kind
- **THEN** the answer is `bad_request`, and no count without the filter

### Requirement: The parts of an answer over groups

Each answer SHALL name the count of its parts. The counts and the sums of all parts together SHALL be equal to the ones of the whole file. All parts of one question on one version of a file SHALL name the same count of parts. A question that needs more than 16 parts SHALL be refused with `too-large`.

#### Scenario: Genes that the file stores apart
- **GIVEN** a file where one gene fits into one read, and five genes do not
- **WHEN** a client asks for five genes
- **THEN** the answer has more parts, and no `too-large`

#### Scenario: A gene of a large file
- **WHEN** a question on a gene has 9 parts, and a client adds the counts and the sums of all of them
- **THEN** the result is the one of all cells, with no cell missing or doubled
