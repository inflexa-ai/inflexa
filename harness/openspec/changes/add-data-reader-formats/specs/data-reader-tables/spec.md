## ADDED Requirements

### Requirement: The data files of SAS, SPSS, and Stata

For a SAS7BDAT, an XPT, a SAV, a ZSAV, or a DTA file, the reader SHALL name the viewer `table`, and give one table with an empty name. A column SHALL have the label of the file, when there is one, and the labels of its values. A row SHALL have the stored value and not its label.

#### Scenario: A column with labels
- **WHEN** a SAV or a DTA file has a column with the values 1 and 2, the label `Sex`, and the labels `Male` and `Female`
- **THEN** the facts have the label and both labels of the values, and the rows have 1 and 2

#### Scenario: The same table from each program
- **WHEN** one table with a text, a number, a date, a time, and a time of a day is stored by each program
- **THEN** each file gives the same rows

#### Scenario: Rows in the middle
- **WHEN** a client asks for rows from row 1,000 of a large file
- **THEN** the answer has exactly these rows, and the count of all rows is in the facts

### Requirement: No wrong value of a data file

A value that the file declares missing SHALL be `null`. A column with a format of a date or a time that the reader knows SHALL have texts, and each other column its stored values. A file with more than one table, or one that the reader cannot decode, SHALL give `unsupported`.

#### Scenario: A file that is cut
- **WHEN** a SAS7BDAT, a SAV, a ZSAV, or a DTA file has fewer rows than it declares
- **THEN** the facts are 422 `unsupported`

#### Scenario: A code for a missing value
- **WHEN** a SAV file declares 999 as missing, and a row has 999
- **THEN** the entry is `null`

#### Scenario: A letter for a missing value
- **WHEN** a SAS or a Stata file has the missing value `.A` or `.a`
- **THEN** the entry is `null`

#### Scenario: The start of each count
- **WHEN** a column of SAS with the format `DATE9.` has 0, one of SPSS with `DATE11` has 86,400, and one of Stata with `%tc` has 1,000
- **THEN** the entries are `1960-01-01`, `1582-10-15`, and `1960-01-01T00:00:01`

#### Scenario: A format of a part of a date
- **WHEN** a column has a format that shows only a part of a date (`MONYY`, `%tq`), or `%tC` of Stata
- **THEN** its kind is a number, and its entries are the stored numbers

#### Scenario: A date after the year 9999
- **WHEN** a date is outside of the years 1 to 9999
- **THEN** the entry of this row is the text of its number, and the other rows have their dates

#### Scenario: A transport file with two tables
- **WHEN** an XPT file has two members
- **THEN** the answer is 422 `unsupported`, and not the first table alone
