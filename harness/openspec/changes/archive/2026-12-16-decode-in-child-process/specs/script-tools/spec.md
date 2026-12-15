## MODIFIED Requirements

### Requirement: A script reads a table through read_table

`read_table` MUST read one table through the guarded read of the workspace, thus a path outside the analysis and a symbolic link are refused. Where the host binds the reference stores, a `/mnt/refs` path MUST read a file of those stores through the guarded read of the reference stores (`ref-store`). It MUST read CSV, TSV, a JSON array of flat objects, and parquet, up to 16 MiB. A `.txt` or `.tab` file MUST read as TSV, because public data portals such as GEO publish their count tables under those names. It MUST give each row as an object keyed by column. A plain decimal number MUST read as a number, and a cell with a leading zero MUST stay text. A larger table and a format with no parser MUST be an error that names an analysis run.

`read_table` MUST take `columns`, `offset`, and `limit`. It MUST give only the named columns and only the rows from `offset`, up to `limit` rows. `rowCount` MUST give the rows of the read, and `totalRows` the rows of the whole table. A parquet read MUST decode only the named columns and rows. A read whose cells pass 500,000 MUST give the first rows of its range that fit the budget, and its `note` MUST name the cut, the offset of the next row, the columns of the read, and the ways to read less. The call of the read in the result of `run_script` MUST carry the note. A parquet read MUST decode only the rows that fit.

#### Scenario: A table with a numeric column and an identifier

- **GIVEN** a CSV with the rows `TP53,0.001,007` and `FLT3,0.2,12` under the header `gene,padj,id`
- **WHEN** a script reads it
- **THEN** the rows are `{ gene: "TP53", padj: 0.001, id: "007" }` and `{ gene: "FLT3", padj: 0.2, id: 12 }`

#### Scenario: A GEO count table reads as TSV

- **GIVEN** a tab-delimited file named `GSE1_RawCountsTable.txt.gz`
- **WHEN** a script reads it with `read_table`
- **THEN** the rows are keyed by the columns of its header

#### Scenario: A table over the cap

- **WHEN** a script reads a CSV of more than 16 MiB
- **THEN** the call throws an Error that names the cap and an analysis run

#### Scenario: A wide parquet table over the cell budget

- **GIVEN** a parquet file of 50,000 rows and 77 columns
- **WHEN** a script reads it with no `columns`
- **THEN** the call gives the first 6,493 rows, `rowCount` 6,493, and `totalRows` 50,000
- **AND** its `note` names the budget, the offset 6,493 of the next row, the columns, `columns`, `offset` with `limit`, and `grep`
- **AND** no page past the rows that fit is decoded

#### Scenario: The same table with columns

- **GIVEN** the same parquet file
- **WHEN** a script reads it with `columns: ["layer", "feature", "signature_class"]`
- **THEN** the rows hold those three columns only, and `rowCount` and `totalRows` are 50,000

#### Scenario: A page of rows

- **WHEN** a script reads a CSV of 1,000 rows with `offset: 100` and `limit: 50`
- **THEN** the rows are the rows 101 to 150 of the table, `rowCount` is 50, and `totalRows` is 1,000

### Requirement: The metrics of the scripts show when a script outgrows the VM

`run_script` MUST count each script by its failure: none, a script error, an exhausted heap, a timeout, an abort, or a fault of the VM. `read_table` MUST count each refused read and each cut read by its reason, and it MUST record the bytes of each read, in buckets from 1 KiB to 64 MiB. A read cut at the cell budget MUST count with the reason `over_budget`, a decode that ran out of memory MUST count with the reason `out_of_memory`, and an answer past its size limit MUST count with the reason `answer_too_large`. A replay MUST count nothing, because it runs no body.

#### Scenario: A table over the cap counts

- **WHEN** a script reads a table of more than 16 MiB
- **THEN** the counter of refused reads grows by one with the reason `too_large`

#### Scenario: A read of some megabytes lands in a bucket

- **WHEN** a script reads a table of 3 MiB
- **THEN** the histogram counts it in the bucket up to 4 MiB, and not in the overflow bucket

#### Scenario: A read over the cell budget counts

- **WHEN** a script reads a table whose cells pass the budget
- **THEN** the read gives the rows that fit, and the counter grows by one with the reason `over_budget`
