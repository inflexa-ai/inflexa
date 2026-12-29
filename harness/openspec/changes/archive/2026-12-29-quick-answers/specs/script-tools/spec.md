## ADDED Requirements

### Requirement: A script measures the rows of a file through measure_rows

When the host gives `askDataReader`, the conversation agent MUST have the script tool `measure_rows`. Without it, the agent MUST have no such tool. The tool MUST take a path, a table of the file, a column that splits the answer into groups, genes and columns of values, and the conditions of a view. The file is one of cells, where each cell is one row, or one with a table: Parquet, CSV, TSV, a workbook, or a data frame of R. For each group it MUST give the count of the rows that pass, and for each gene and column the count of the rows with a number, the mean, and the share above 0. An answer in one part MUST also give the smallest number, the median, and the largest one. The answer MUST name the file, its version, and that it is exact.

#### Scenario: A gene by cell type
- **GIVEN** a file whose answer has two parts
- **WHEN** a script asks for `GNLY` by the cell type
- **THEN** each group has the count, the mean, and the share of both parts together, the largest group first
- **AND** the call record names the read by its path with the hash `version:` and the version of the file

#### Scenario: Only a path
- **WHEN** a script gives a path and no question
- **THEN** the answer has the columns with their kinds, the maps, and the count of the cells

#### Scenario: The circled cells
- **GIVEN** a view with a selected shape that is a saved region
- **WHEN** a script gives the shape as a condition
- **THEN** the data reader gets the map and the shape, and no mark of the saved region

#### Scenario: A gate on two columns
- **WHEN** a script gives a box or a free shape on two columns or genes, with no map
- **THEN** the data reader gets it as it is, and an error names each absent one of the two

#### Scenario: A condition that has no answer
- **WHEN** a script gives a condition of single rows
- **THEN** the call fails before a read, and no answer comes without the condition

#### Scenario: A name that the file does not have
- **WHEN** a script asks for `gnly`, and the file has `GNLY`
- **THEN** the error names `gnly` and `GNLY`, and an absent column or map gives the ones of the file

#### Scenario: A name that reads as an instruction
- **WHEN** a column of the file has a name with a line break and 500 characters
- **THEN** an error gives the name as one quoted text of at most 80 characters

#### Scenario: Significant genes by contrast
- **GIVEN** a table of results with the columns `contrast`, `lfc`, and `padj`
- **WHEN** a script asks for `lfc` by `contrast` with `padj` below 0.05
- **THEN** each contrast has its count of rows and the mean, the median, and the ends of `lfc`

#### Scenario: A file with more than one table
- **WHEN** a script names no table of a workbook with two sheets
- **THEN** the error names the two sheets
- **AND** the same question with one of them as `table` gives its answer

#### Scenario: A column that a table does not have
- **WHEN** a script names a column that the table does not have, or one whose name two columns have
- **THEN** the error names it, and the reader gets no question about rows

#### Scenario: A file with no rows
- **WHEN** the file is an image
- **THEN** the error says that the file has no cells and no table

#### Scenario: A host with no data reader
- **WHEN** the host gives no `askDataReader`
- **THEN** the script tools of the conversation agent do not include `measure_rows`

### Requirement: An answer about rows is whole or an error

`measure_rows` MUST add all parts of an answer. When a part fails, the call MUST fail, and it MUST NOT give the sum of the other parts. All parts MUST be of one version of the file. When the file changes during the read, the tool MUST ask the whole question again one time.

#### Scenario: A part that fails
- **WHEN** the second part of an answer gives `too_large`
- **THEN** the call fails with this reason

#### Scenario: Parts that do not fit
- **WHEN** a part names another count of parts than the first one, or more than 16
- **THEN** the call fails, and no sum comes back

#### Scenario: A file that changes
- **WHEN** the file gets the version `v2` between two parts
- **THEN** the answer is the one of all parts of `v2`, and it names `v2`

### Requirement: The agents leave the data reader to the persons

All agents of one host process together MUST have at most two reads of the data reader at the same time. The tool MUST ask a busy reader again for at most one minute, and then the error MUST say that a new try can work.

#### Scenario: A reader that starts
- **WHEN** the reader is busy for the first two questions
- **THEN** the script gets the answer
- **AND** a reader that stays busy gives an error that is worth a new try

### Requirement: The read view decides before the data reader

The tool MUST decide each path through the read view of the session before it asks the host. The host MUST get the root, the path below it, and the version of the file that the tool found. The host MUST decide the right of the person again at each question.

#### Scenario: A file that the person cannot read
- **WHEN** a script names a file of a drive that is not in the view
- **THEN** the call fails, and the host gets no question
- **AND** a host that refuses the file at the question gives the same error
