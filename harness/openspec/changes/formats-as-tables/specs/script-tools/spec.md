# Spec Delta

## MODIFIED Requirements

### Requirement: A script measures the rows of a file through measure_rows

When the host gives `askDataReader`, the conversation agent MUST have the script tool `measure_rows`. Without it, the agent MUST have no such tool. The tool MUST take a path, a table of the file, a column that splits the answer into groups, genes and columns of values, and the conditions of a view. The file is one of cells, where each cell is one row, or one with a table: Parquet, CSV, TSV, a workbook, a data frame of R, GMT gene sets, BIOM 1.0 JSON, or a FASTQ summary. The folder of a 10x matrix is one file of cells: the data reader gets its matrix, its barcodes, and its features, in this order, and the version of the answer changes with each of them. For each group it MUST give the count of the rows that pass, and for each gene and column the count of the rows with a number, the mean, and the share above 0. An answer in one part MUST also give the smallest number, the median, and the largest one. The answer MUST name the file and its version. The answer MUST give `exact: true` for a complete source and `exact: false` for a truncated FASTQ sample. For either FASTQ case it MUST also give `readSample` from the reader facts.

#### Scenario: A gene by cell type
- **GIVEN** a file whose answer has two parts
- **WHEN** a script asks for `GNLY` by the cell type
- **THEN** each group has the count, the mean, and the share of both parts together, the largest group first
- **AND** the call record names the read by its path with the hash `version:` and the version of the file

#### Scenario: Only a path
- **WHEN** a script gives a path and no question
- **THEN** the answer has the columns with their kinds, the maps, and the count of the cells

#### Scenario: The matrix folder of 10x
- **WHEN** a script gives the folder of a 10x matrix
- **THEN** the answer names the folder, and the call record names each of the three files

#### Scenario: Another folder
- **WHEN** a script gives a Zarr store, or a folder with a part of a 10x matrix
- **THEN** the call fails before a read, and the error says that the path is a folder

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

#### Scenario: Counts of a truncated FASTQ sample
- **WHEN** a script measures a FASTQ summary based on a truncated sample
- **THEN** the answer gives the summary table counts with `exact: false` and the read sample count and truncation flag
