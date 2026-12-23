## ADDED Requirements

### Requirement: An index root keeps the time of its last listing

Each write of a complete listing of an index root MUST set the time when the listing began on the row of the index root, after the items. The time MUST NOT move back. A listing that fails, and a listing that stopped before its end, MUST NOT change it. A versioned migration MUST add the value, and a row that the migration finds MUST keep none.

#### Scenario: A profile and a refresh of the facts
- **WHEN** a profile saves a listing, and later a refresh of the facts saves one
- **THEN** the row has the time of the second listing

#### Scenario: A listing that ends after a newer attempt started
- **GIVEN** a listing that began before a new index of the same index root
- **WHEN** the new index fails before its listing, and then the older listing is saved
- **THEN** the index root still counts as one whose last index failed before its listing

#### Scenario: The host refuses the listing
- **GIVEN** an index root with the time of a listing
- **WHEN** the host refuses the next listing
- **THEN** the time does not change

## MODIFIED Requirements

### Requirement: The columns of a table come from its header, for delimited text and for Parquet

The columns of an item SHALL be the names in the header line of a delimited table, or the names of the top-level fields of the schema of a Parquet table. The harness SHALL read only the footer of a Parquet file, up to the table cap of `read_table`, and SHALL decode it in a decode worker.

#### Scenario: A step writes a Parquet table
- **WHEN** a step writes `output/de.parquet` with the columns `gene`, `score`, and `rank`
- **THEN** its item holds these columns, and a search for `score` gives the file, with the place `column` in `why`

#### Scenario: A group of Parquet tables
- **GIVEN** a step with 12 Parquet tables of one schema and one note on their group
- **WHEN** an agent searches for a column of them
- **THEN** a hit gives the group, with the columns of its first table
