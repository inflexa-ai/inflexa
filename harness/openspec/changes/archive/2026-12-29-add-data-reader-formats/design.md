# Design

## Context

See `proposal.md` for the reason. The formats are the ones of the research page that the user accepted on 2026-12-29. Trees, NRRD, one DICOM file, and HIC need no reader: they are small, or a library reads them in parts in the browser.

## Goals / Non-Goals

**Goals:** each format opens in a viewer that the contract has, with the numbers of the file.

**Non-Goals:** the gates of a cytometer, a map of the cells made from a matrix (UMAP), the catalogs of SAS, HIC, and maps of single cells (SCOOL).

## Decisions

### 1. A matrix of 10x is a file of cells, and not a table of cells

The research page had a table with one row for each cell. The 10x HDF5 file already opens as cells, and it has the same content. Thus both give the same facts, and the HDF5 file changes too: today it opens with no map, and the viewer shows only its counts. The viewer of cells refuses a file with no map, thus the reader makes one from the two numbers that tell if a sample is good. A person can also color it by a gene, which a table cannot do.

### 2. The text matrix has one way to be read

Each read goes through the text in pieces, and numpy makes the numbers. Measured on 2026-12-29 through the service in a container on a laptop, with a storage of 20 ms for each request and 625 Mbit/s, and other work at the same time. The sample is the public `pbmc_10k_v3` of 10x: 11,769 cells and 24,825,783 stored numbers.

| Read | Folder, 94 MB | HDF5, 37 MB |
| --- | --- | --- |
| Facts | 0.3 s | 0.2 s |
| Map | 9.1 s | 2.1 s |
| One gene | 8.9 s | 1.2 s |

A made folder with 50,000,000 numbers took 16.5 s, and one with 60,000,000 did not end within the 20 s. Thus the limit is about 50,000,000 numbers, which is about 20,000 cells. A faster search for one gene exists, but the map needs all numbers in each case, and two ways can disagree.

The format permits each place one time. A place that comes two times would give its cell one gene too many, thus the reader refuses it, also in HDF5. It compares the places of a piece, and takes the ones of the last cell and of the last feature into the next piece. This finds each such place when the numbers are in the order of the cells or of the features, as the usual programs write them. In a file with no order, a full check needs all places in memory. Thus the reader refuses such a file.

### 3. An FCS file is a file of cells

An event is a cell, and a channel is a column. All reads with one limit give the same events, thus an app can draw each pair of channels with the reads that exist. The map in the facts is the scatter, because each person looks at it first.

The reader gives linear values with the spillover taken away, as FlowJo and flowCore do. It does not change them to a scale for a drawing: a number of a region must be a number of the instrument. The app gets the `cofactor` and draws `asinh(value / cofactor)`. An axis has the name of its column, thus the map needs no field of its own.

The matrix of a file (`$SPILLOVER`, `SPILLOVER`, or `SPILL`) names its channels. A file with no matrix has nothing to take away, for example a mass cytometer. Some instruments write only the names of the channels and no number, when nobody made a matrix. A matrix that names none of the channels belongs to the file before an export: FlowJo writes compensated values with the names `Comp-FITC-A`, and keeps the old matrix. In these cases the stored values are the right ones. Each other matrix that the reader cannot use is a refusal, because the values would look compensated and are not.

OpenReadout decodes the events. On 18 public files of different instruments, the values of the reader are the ones of FlowKit.

### 4. The labels of a value stay beside the value

SPSS and Stata store `1` and say that it means `Male`. A scale from 0 to 10 often has a text only for 0 and for 10. A column cannot hold both, and a rule that decides would be wrong for some files. Thus the rows have the stored number, and the facts have the texts.

### 5. Dates come from the format of a column

These files store a date as a number, and the format of the column says that it is one. The library can also make the dates, but it fails for all rows when one of them is after the year 9999, and it does not say which columns it changed. Thus the reader has its own list of formats. A format that is not in the list gives the stored number.

| Program | Date | Date with a time | Time |
| --- | --- | --- | --- |
| SAS: the name of the format without its width | days from 1960-01-01: `DATE`, `DDMMYY`, `MMDDYY`, `YYMMDD`, each also with the letter of its separator (`B`, `C`, `D`, `N`, `P`, `S`), `WEEKDATE`, `WEEKDATX`, `WORDDATE`, `WORDDATX`, `JULIAN`, `E8601DA`, `B8601DA`, `IS8601DA` | seconds from 1960-01-01: `DATETIME`, `DATEAMPM`, `MDYAMPM`, `DTDATE`, `E8601DT`, `B8601DT`, `IS8601DT`, `B8601DN`, `E8601DN` | seconds: `TIME`, `TIMEAMPM`, `TOD`, `HHMM`, `E8601TM`, `B8601TM`, `IS8601TM` |
| SPSS | seconds from 1582-10-14: `DATE`, `ADATE`, `EDATE`, `JDATE`, `SDATE` | seconds from 1582-10-14: `DATETIME`, `YMDHMS` | seconds: `TIME`, `DTIME` |
| Stata | days from 1960-01-01: `%td` and `%d`, also with a mask | milliseconds from 1960-01-01: `%tc` with a mask that has a part of a date, or with no mask | milliseconds from 1960-01-01, and only the time of the day: `%tc` with only `HH`, `MM`, `SS` in its mask |

`%tC` of Stata counts leap seconds, and the reader has no list of them. Thus its columns have the stored numbers.

### 6. A file that is cut has no facts

The facts say how many cells or rows a file has. Thus they also read the last event of an FCS file and the last row of an SPSS or a Stata file. This is one seek, except for a compressed SPSS file, where it needs the whole file (87 MB: 0.05 s without the storage). Only the facts read the last row, because a read of rows proves each row that it gives. The library itself refuses a SAS7BDAT file with a missing page. An XPT file has no count.

### 7. A read of contacts names bins

The place of a bin counts through the whole genome. Thus one read can show the whole genome, one sequence, or a corner between two sequences. The answer has each value, also the zeros: 1,000 x 1,000 values take 4 MB, and a picture needs no larger part.

### 8. MGF has its own parser

OpenReadout 0.4.0 does not read MGF. The format is text with a few rules, and the parser is short.

## Risks / Trade-offs

- [`pyreadstat` is one more C library that takes a hostile file] → It runs in the locked process, as each other one. The README names it for the watch of vulnerabilities.
- [A spillover matrix in a file can be the one of the instrument, and not the final one of a person] → It is what the usual programs take first. The contract says that the values are changed.
- [A matrix folder above about 50,000,000 numbers gives `too-large`] → The HDF5 file of the same sample opens.
- [The cofactors are the usual ones, and not the best ones for each channel] → They change only the drawing.
