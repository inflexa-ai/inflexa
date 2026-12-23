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
