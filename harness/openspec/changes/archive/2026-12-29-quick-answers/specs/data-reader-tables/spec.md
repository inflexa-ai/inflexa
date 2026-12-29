## ADDED Requirements

### Requirement: The facts of a Parquet and of a text file

For a Parquet file and for a CSV or TSV file, the facts SHALL give one table with the name `""`, the count of its rows, and its columns with their kinds. The facts SHALL tell the kind of a column from the type of a Parquet file, or from the first 4 MiB of a text file. A question SHALL take a column as numbers only when each of its entries is a number or missing. The reader SHALL take the names of the columns of a text file from its first record, and it SHALL refuse a file whose records do not have one count of entries.

#### Scenario: A record with too few entries
- **WHEN** one record of a CSV file has fewer entries than the first one
- **THEN** the answer is `unsupported`, and no count comes back

#### Scenario: A large integer of a Parquet file
- **WHEN** a column of integers has one above 2^53, and a client asks for its groups
- **THEN** the names of the groups have each digit
- **AND** a question for its mean is `bad_request`

#### Scenario: Two names that differ by their case
- **WHEN** a Parquet file has the columns `a`, `A`, and `A_1`
- **THEN** the facts have these three names, and each one gives its own numbers

#### Scenario: A text after many numbers
- **WHEN** a column of a CSV file has a text after the first 4 MiB, and a client asks for its mean
- **THEN** the answer is `bad_request`, and no mean leaves the text out

### Requirement: An answer over the rows of a table

The read `aggregate` SHALL answer the same question for a table that the facts name: a Parquet file, a CSV or TSV file (plain or in gzip), a sheet of a workbook, and a data frame of R. A row SHALL pass a filter when it passes the same filter of a view of the table. The answer SHALL have one part, and for each measure of a group also the smallest number, the median, and the largest one. A column of whole numbers SHALL also give groups. No text of a request SHALL be a part of a query that an engine runs.

#### Scenario: The same rows in each format
- **WHEN** one table is stored as CSV, TSV, gzip, Parquet, and a workbook, and a client asks the same questions
- **THEN** each file gives the same groups, counts, sums, and medians

#### Scenario: An odd text of a CSV file
- **WHEN** a column of a CSV file holds `007`, `1e-400`, or an integer above 2^53
- **THEN** the reader takes it as `contracts/table-cell.ts` does: text, the smallest number, and text

#### Scenario: A text that looks like a number in a Parquet file
- **WHEN** a column of texts of a Parquet file holds `001`
- **THEN** it is a column of texts, and its groups keep the zeros

#### Scenario: A name that reads as a query
- **WHEN** a request names the column `c0") --`
- **THEN** the answer is `not_found`

#### Scenario: Too many groups
- **WHEN** a question gives more than 100,000 groups
- **THEN** the answer is `too-large`, and no part of the groups comes back
