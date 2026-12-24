# Spec Delta

## ADDED Requirements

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
