# data-reader-tables Specification

## Purpose

The data reader gives a viewer the rows of a table that a browser cannot read, and says what is in a file that has no other viewer.

## Requirements

### Requirement: The facts of a table

For an RDS or RData file that has a data frame or a matrix and no study of cells, the reader SHALL name the viewer `table`, and give for each table its name, the count of its rows, and its columns in their order. Each column SHALL have a name and one of three kinds: `text`, `number`, or `integer`. Row names of the object SHALL be the first column, with an empty name. The plain count of the rows is no name.

#### Scenario: Two data frames in one file
- **WHEN** an RData file has two data frames and a number
- **THEN** the facts name both tables by the names that they have in R

#### Scenario: Two columns with one name
- **WHEN** a data frame has two columns with the same name
- **THEN** both are in the facts, and a client reads each one by its place

### Requirement: Some columns of some rows

A read SHALL name one table of the facts, the places of its columns from 0 with each place one time, the first row from 0, and a count of rows. The reader SHALL answer as JSON with the first row, the count of the rows in the answer, and one list for each asked column in the asked order. A read SHALL ask for at most 200,000 cells. An answer SHALL be at most 5 MB. When the texts are longer, the answer SHALL have fewer rows than the read asked for.

#### Scenario: Long texts
- **WHEN** 1,000 asked rows have texts of 10 kB each
- **THEN** the answer is smaller than 5 MB, says how many rows it has, and the next read starts after them

#### Scenario: One row that is too long
- **WHEN** the first asked row alone is larger than 5 MB
- **THEN** the answer is `too-large`, and not an answer with no row

#### Scenario: A table or a column that the file does not have
- **WHEN** a read names another table, or a place after the last column
- **THEN** the answer is 404 `not_found`

### Requirement: The values of a table

A missing entry SHALL be `null`. An infinite number and a number that is not a number SHALL be the texts `Infinity`, `-Infinity`, and `NaN` in a column of numbers. Each other number SHALL be the number of the file.

#### Scenario: Each type of a column
- **WHEN** a client reads a data frame with a factor, a text, a logical value, an integer, a number, a date, and a time
- **THEN** the numbers are the ones of R, a logical value is the text `true` or `false`, a date is `2026-01-31`, and a time is in UTC as `2026-01-31T12:00:00Z`

#### Scenario: An integer that a browser cannot hold
- **WHEN** a column of 64-bit integers has a number above 2^53
- **THEN** the column has the kind `text`, and each number is exact

### Requirement: No guess for an unknown type

The reader SHALL never give a number for an entry whose type it does not know. A column of such a type SHALL be text that names the type in each entry. An object with no viewer SHALL give a summary, and a file whose form the reader does not know SHALL give `unsupported`.

#### Scenario: A list in a column
- **WHEN** a column of a data frame holds a list for each row
- **THEN** its kind is `text`, and each entry names the type and no value

#### Scenario: A number with a class that changes its meaning
- **WHEN** a column has numbers and a class that the reader does not know, also when a known class comes after it
- **THEN** each entry names the class, and no entry is a number

### Requirement: The summary of a file

For an R file with no table and no study of cells, the reader SHALL name the viewer `summary`, and give the format, the count of all parts with the object itself (`total`), and at most 1,000 parts, the outer ones first: the path of each part as text, its type, and its size in bytes or `null`. No read SHALL take a path.

#### Scenario: A model of R
- **WHEN** a client asks for the facts of an RDS file with a linear model
- **THEN** the summary names the type of the object and of its parts, and no value of them

#### Scenario: More parts than the bound
- **WHEN** an object has 5,000 parts
- **THEN** the summary has 1,000 of them, and the count is 5,000

### Requirement: The sheets of a workbook

For a workbook (XLSX, XLSM, XLSB, XLS, or ODS), the reader SHALL name the viewer `table`, and give one table for each sheet with a cell, in the order and with the name of the workbook. A hidden sheet SHALL be there. A chart and a sheet with no cell SHALL not.

#### Scenario: A workbook with different sheets
- **WHEN** a workbook has a sheet with data, a hidden sheet, a chart, and an empty sheet
- **THEN** the facts have the sheet with data and the hidden sheet

#### Scenario: Two sheets with one name
- **WHEN** a workbook has two sheets with the same name, or a sheet and a chart
- **THEN** the answer is `unsupported`, because a name could give the rows of the other one

#### Scenario: The same table in each format
- **WHEN** the same sheet comes as XLSX, XLSB, XLS, and ODS
- **THEN** each file gives the same rows

### Requirement: The names of the columns of a sheet

The first row with a cell SHALL give the names of the columns when each of its cells is text or empty, and more than half of them are text. A column with no text there SHALL have its letter as its name. In each other case, all columns SHALL have their letters, and the first row SHALL be data.

#### Scenario: A table with names
- **WHEN** the first row is `gene`, an empty cell, `padj`
- **THEN** the columns are `gene`, `B`, and `padj`, and the first row of data is the second row of the sheet

#### Scenario: A title above a table
- **WHEN** the cell B2 has a title, and a table with the columns B and C starts in the next row
- **THEN** the columns are `B` and `C`, and the title is in the first row of the data

#### Scenario: Names of groups above the names of the columns
- **WHEN** the first row has a text above only 2 of 11 columns, and the second row has the names
- **THEN** the columns have their letters, and both rows are data

### Requirement: The values of a cell

A column with only numbers SHALL be `integer` when each one is whole and between -2^53 and 2^53, and else `number`. Each other column SHALL be `text`. An empty cell, a cell with an error, and a formula with no stored result SHALL be `null`. The numbers SHALL be the stored ones, not the rounded ones that a program shows.

#### Scenario: Each type of a cell
- **WHEN** a sheet has a logical value, a date, a time, a time of a day, and a duration of 30 hours
- **THEN** they are the texts `true`, `2026-01-31`, `2026-01-31T12:00:05`, `08:30:00`, and `30:00:00`

#### Scenario: A long duration in an ODS file
- **WHEN** an ODS file has a duration of 30 hours
- **THEN** its entry is the text of the file, for example `PT30H00M00S`

#### Scenario: Numbers and texts in one column
- **WHEN** a column has the number 1, the number 2.5, and the text `x`
- **THEN** its kind is `text`, and its entries are `1`, `2.5`, and `x`

#### Scenario: A calendar that starts in 1904
- **WHEN** two workbooks have the same day, and one of them counts the days from 1904
- **THEN** both give the same date

### Requirement: A workbook has a bound

The reader SHALL refuse a workbook above 128 MiB, and a ZIP workbook whose list has a part with more than 256 MiB unpacked, with `too-large`, before it fetches the whole file. For a list that lies, and for XLS, which is not packed, the limits of a read SHALL hold. It SHALL refuse a ZIP file that is no workbook with `unsupported` before it fetches the whole file. It SHALL run no formula and no macro, and open no link.

#### Scenario: Another ZIP file
- **WHEN** a ZIP file of 100 MB holds pictures
- **THEN** the answer is `unsupported`, and the reader fetched less than 10 MB

#### Scenario: A part that unpacks without end
- **WHEN** a sheet unpacks to more memory than a read has, and the list of the ZIP says that it is small
- **THEN** only this read fails, and the next read succeeds

#### Scenario: A workbook with a password
- **WHEN** a workbook is encrypted
- **THEN** the answer is `unsupported`
