# Spec Delta

## ADDED Requirements

### Requirement: The columns of a table come from its header, for delimited text and for Parquet

The columns of an item SHALL be the names in the header line of a delimited table, or the names of the top-level fields of the schema of a Parquet table. The harness SHALL read only the footer of a Parquet file, up to the table cap of `read_table`, and SHALL decode it in a decode worker.

#### Scenario: A step writes a Parquet table
- **WHEN** a step writes `output/de.parquet` with the columns `gene`, `score`, and `rank`
- **THEN** its item holds these columns, and a search for `score` gives the file with the match kind `column`

#### Scenario: A group of Parquet tables
- **GIVEN** a step with 12 Parquet tables of one schema and one note on their group
- **WHEN** an agent searches for a column of them
- **THEN** a hit gives the group, with the columns of its first table

### Requirement: The columns of an item have a bound, and a header that does not read costs only them

An item SHALL hold at most 200 names, and at most 256 KiB of names, whatever the format. A header that does not read SHALL cost only the columns of its item, with a warning, and SHALL NOT fail the step or the profile.

#### Scenario: A very wide Parquet table
- **WHEN** a step writes a Parquet table with 1,000 columns
- **THEN** its item holds the first 200 names

#### Scenario: A file that is no Parquet
- **WHEN** a step writes text into `output/broken.parquet`, beside a correct table
- **THEN** the step completes, the item of the broken file has no columns, the item of the correct table has its columns, and a warning names the broken file

### Requirement: The reads of many Parquet headers have one bound

The Parquet headers of one registration, and those of the notes of one profile, SHALL hold at most one decode slot, and SHALL share one limit of time. Past the limit, the harness SHALL read no more Parquet headers, the other tables SHALL have no columns, and the harness SHALL log it one time.

#### Scenario: The limit of time ends
- **GIVEN** a step with many Parquet tables, whose headers take more time than the limit
- **WHEN** the step registers its files
- **THEN** each file has its item, the tables past the limit have no columns, and one warning gives their count

### Requirement: The read of a Parquet header has a memory bound that no footer passes

The harness SHALL read the columns and the row count of a Parquet header in one pass over the bytes of the footer. It SHALL keep the count of all columns and the first names, at most 10,000 names and at most 256 KiB, and SHALL build no object for another element. A row count that is negative or past the safe integers SHALL make the file no Parquet. Thus a step or a profile that runs again after a restart can read the same file again.

#### Scenario: A profile of a drive with a Parquet table
- **GIVEN** a drive with the described table `tables/counts.parquet`
- **WHEN** the profile completes
- **THEN** the item and the embedded text of the note name its columns

#### Scenario: A footer whose groups nest deep
- **GIVEN** a step with a file whose footer of 1 MiB nests 500 groups above some hundred thousand leaves
- **WHEN** the step registers its files
- **THEN** the item holds the one top-level name, and the decode stays inside the memory of its worker

#### Scenario: A nested column
- **WHEN** a step writes a Parquet table whose column `s` holds the fields `a` and `b`
- **THEN** the item holds the name `s`, and no name of a field below it
