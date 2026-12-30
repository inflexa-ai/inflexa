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

### Requirement: The facts of a Parquet and of a text file

For a Parquet file and for a CSV, TSV, or MAF file, the facts SHALL give one table with the name `""`, the count of its rows, and its columns with their kinds. The facts SHALL tell the kind of a column from the type of a Parquet file, or from the first 4 MiB of a text file. A question SHALL take a column as numbers only when each of its entries is a number or missing. The reader SHALL take the names of the columns of a text file from its first record, and it SHALL refuse a file whose records do not have one count of entries.

Lines that start with `#` can stand above the table of a text file, with empty lines between them. The run of such lines right above the first line with no `#` SHALL belong to the table when each of them has as many entries as that line, and the first of the run SHALL give the names. Each other line above the table SHALL be a comment. The harness reads a table with the same rule.

#### Scenario: A version above the names
- **WHEN** a MAF file starts with `#version 2.4`, and the names of 17 columns are in the next line
- **THEN** the facts have the 17 columns, and the version is no row

#### Scenario: A name that starts with a hash
- **WHEN** a file starts with `#chrom` and `start`, and the first row has two entries
- **THEN** the first column is `#chrom`

#### Scenario: A first row that starts with a hash
- **WHEN** a table has the names `#id` and `x`, and its first row is `#1` and `5`
- **THEN** this row is in the answers

#### Scenario: A comment that the engine cannot leave out
- **WHEN** a comment has a quote at the start of an entry, or its line has another end than the line of the names
- **THEN** the answer is `unsupported`, and no answer has fewer rows than the file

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

### Requirement: The altered samples of genes

The read `alterations` SHALL count the samples with an alteration for some genes of a Parquet or of a text file, over all rows that pass its filters. A client SHALL name the columns of the sample, the gene, and the class, and either the genes or how many of the most altered ones it takes, at most 60. A row with no class SHALL be no alteration, and its sample SHALL be in the answer. The answer SHALL have each class of a gene in a sample, and the altered rows of each sample and class over all genes. More than 100,000 samples, more than 50 classes, or an answer above 5 MB SHALL give `too-large`.

#### Scenario: A whole cohort
- **WHEN** a client asks for the 30 most altered genes of a MAF file with 1,611 genes
- **THEN** the answer has 30 genes with the most altered first, the count 1,611, and all samples of the file

#### Scenario: The same rows in the harness
- **WHEN** a client asks for the genes of a table of the shared fixture `alterations.json`, as text, in gzip, or as Parquet
- **THEN** each answer is the one of the fixture

#### Scenario: Genes with the same count
- **WHEN** some genes have the same count of altered samples, and only one of them fits
- **THEN** the first one by its name is in the answer

#### Scenario: A gene that the table does not have
- **WHEN** a client names a gene that no row has
- **THEN** the gene is in the answer with 0 samples

#### Scenario: A track with two values
- **WHEN** a sample has the sex `M` in one row and `F` in another one, and a client asks for this track
- **THEN** the answer is `bad_request`

#### Scenario: A file with other tables
- **WHEN** a client asks for the alterations of a workbook or of a file of cells
- **THEN** the answer is `not_found`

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

### Requirement: Scientific files give named tables

The reader SHALL give the existing table facts, rows, and aggregate answers for GMT, BIOM 1.0 JSON, and FASTQ. It SHALL refuse an invalid layout with `unsupported`. It SHALL bound each read and report `too-large` when a GMT or BIOM file exceeds its limit.

#### Scenario: GMT memberships
- **WHEN** a client opens a GMT file
- **THEN** the Sets table has one row per distinct pair of set and gene
- **AND** the reader skips empty gene fields
- **AND** repeated fields count once toward the membership limit

#### Scenario: An identifier that looks like a missing value
- **WHEN** a GMT set or gene or a BIOM ID has the text `NA`
- **THEN** the rows and aggregate groups keep the identifier

#### Scenario: BIOM abundances
- **WHEN** a client opens a BIOM 1.0 JSON matrix
- **THEN** Abundance gives the nonzero taxon, sample, and count rows, and Taxa and Samples give all IDs

#### Scenario: An invalid file
- **WHEN** the reader finds an invalid GMT, BIOM, or FASTQ record in the data it reads
- **THEN** it gives `unsupported`

### Requirement: The named tables have stable schemas

The reader SHALL give the columns in the listed order and types.

#### Scenario: The column definitions of the named tables
- **WHEN** a client asks for the facts of a supported file
- **THEN** the facts give these tables and columns in order

| File | Table name | Columns in order (`t` text, `i` integer, `n` number) |
| --- | --- | --- |
| `.gmt` | Sets | set (t), gene (t) |
| `.biom` (BIOM 1.0 JSON) | Abundance | taxon (t), sample (t), count (n) |
| | Taxa | taxon (t) |
| | Samples | sample (t) |
| `.fastq`, `.fq`, or either with `.gz` | Quality by position | position (i), reads (i), mean (n), q1 (n), median (n), q3 (n) |
| | Read length | length (i), reads (i) |
| | GC | gc_percent (i), reads (i) |
| | Duplicates | copies (i), sequences (i) |

### Requirement: GMT and BIOM reads have limits

GMT and BIOM SHALL refuse a source over 16 MiB. GMT SHALL refuse more than 1,000,000 distinct memberships. BIOM SHALL refuse more than 250,000 rows per table, dense cells, or sparse entries. The reader SHALL reject negative or nonfinite abundances and duplicate IDs or sparse coordinates.

#### Scenario: A file over the bound
- **WHEN** a GMT or BIOM file exceeds its source or table limit
- **THEN** the reader gives `too-large`

### Requirement: FASTQ reads give a bounded sample

The reader SHALL process plain and gzip four-line records with Phred+33. It SHALL stop after 100,000 reads or a decoded prefix of 64 MiB, whichever comes first. If the decoded prefix ends within a record, the reader SHALL discard the incomplete record and mark the sample truncated. Source reads above 512 MiB SHALL return `too-large`. A malformed complete record or unexpected EOF within a record SHALL return `unsupported`. The reader uses a lookahead to tell a sample at the exact limit from one with more data.

#### Scenario: FASTQ from a trimming tool
- **WHEN** a FASTQ file contains zero-length reads, dots for uncalled bases, or blank lines at the end
- **THEN** the reader counts the zero-length reads at length zero, excludes dots from the GC denominator, and skips the final blank lines

#### Scenario: FASTQ reaches the read limit
- **WHEN** the file has more than 100,000 reads
- **THEN** the tables describe at most the first 100,000 reads and the facts say that the sample is truncated

### Requirement: FASTQ statistics describe the sampled reads

The facts SHALL give `readSample: {count: number, truncated: boolean, qualityPositions?: number}`.

Positions start at 1. Quality is Phred+33. Quartiles use linear interpolation of sorted scores at zero-based ranks `(reads - 1) × p`. GC is the nearest integer percentage of G and C among called A, C, G, T, and U bases, with ties rounded up. Reads with no called bases do not enter the GC table. Duplicates count distinct full sequences at each copy count.

#### Scenario: FASTQ quality tables
- **WHEN** a client opens a plain or gzip FASTQ file
- **THEN** it gets Quality by position, Read length, GC, and Duplicates
- **AND** the facts give the read sample count and whether it is truncated

#### Scenario: FASTQ contains long reads
- **WHEN** a sampled read contains more than 10,000 bases
- **THEN** the quality table gives the first 10,000 positions and `readSample.qualityPositions` gives that limit
- **AND** read length, GC, and duplicates use each complete read
