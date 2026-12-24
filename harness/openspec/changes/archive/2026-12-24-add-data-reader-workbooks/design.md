# Design

## Context

The viewer `table` has facts (tables with columns of a kind) and reads of `rows`. Only files of R have it today. Each read runs in a new locked process with 1 GiB and 20 seconds, and the reader finds the format from the first bytes.

### Measured on a laptop, 2026-12-24, in the locked process

| Workbook | Unpacked | Time | Memory |
| --- | --- | --- | --- |
| a real one, 7 sheets, 263,000 cells, 1 MB | 6 MB | 0.1 s | 27 MiB |
| 100,000 rows x 20 numbers, 12 MB | 100 MB | 1.1 s | 192 MiB |
| 5,000,000 numbers in one sheet | 139 MB | 2.4 s | 408 MiB |
| 5,000,000 different texts in one sheet | 279 MB | 3.8 s | 538 MiB |
| 10,000,000 numbers of one digit | 161 MB | 3.9 s | 711 MiB |
| 15,000,000 numbers | 420 MB | the process ends | above 1 GiB |

- Dates are right in XLSX, XLSB, XLS, and ODS, also in a workbook that counts its days from 1904.
- A cell with an error (`#N/A`) and a formula with no stored result come as an empty text. The library does not tell them from an empty cell.
- A chart sheet gives rows that are not there (XLS), or an error (XLSB). Its type is known before the read.
- The rows of a sheet start at row 1, also when the first cells are lower. The columns start at the first column with a cell.
- A negative time in an Excel file loses its sign: -0.5 days comes as 12:00. A time is rounded to a millisecond.
- A duration of a day or more in an ODS file comes as its text, `PT30H00M00S`. The library does not say that it was a duration.
- The library finds a sheet by its name, also when the caller gives its place.
- One stray cell at the end of a sheet makes the library ask for all cells before it. It refuses more than 100,000,000 of them. Below this, the process ends when the memory does.
- The library makes its dates through a module that Python loads at the first date. In the lock this load fails.

## Goals / Non-Goals

**Goals:**

- The rows of each sheet, with the numbers of the file, and never a wrong date.
- The same answers as a table of R, thus one viewer.

**Non-Goals:**

- The look of a cell: percent, colors, merged cells, and the rounding that Excel shows. The value is the stored one.
- Formulas, charts, pictures, and macros. The reader runs nothing.
- The place of a table inside of a sheet with a title above it.
- A CSV file that has the name `.xls`. Its content is no workbook, and the answer is `unsupported`.

## Decisions

**`python-calamine`.** It reads each of the formats (XLSM is an XLSX file with macros, which nothing runs), in a language that does not overrun its memory, and it needs no other package. `openpyxl` reads only XLSX, in Python, and needs some ten times more time. A reader of our own would have to know the forms of dates of four formats. The lock and the bounds stay the protection: the library sees a file of a stranger only there.

**The list of the ZIP comes first.** A workbook is a ZIP file, and many other files are too. The reader reads the list at its end, and refuses a ZIP with no `xl/workbook` part and no type of an ODS workbook. Then it does not fetch 400 MB of a picture archive. The same list has the unpacked size of each part. A part above 256 MiB gives `too-large`. A list can lie, and then the memory and the time of the process are the bound. XLS is not packed, thus the size of its file is the bound.

**The whole file is fetched, at most 128 MiB.** The library needs it in memory. The unpacked sheets are far larger than the file, thus this is no new limit for real workbooks without large pictures.

**A sheet is parsed for each read.** `rows` parses only its sheet. There is no cache, as for each other format.

**The first row gives the names when it has only texts, in more than half of its cells.** A cell with no text in it gets the letter of its column. A title above a table, and a row that names groups of columns, fill only some cells. The real workbook has such rows, and their texts are no names of a column. In each other case the columns have letters, and each row is data. A sheet of only texts and with no names shows its first row as the names. Each table of a CSV file does the same, and a person still sees the row. Thus nothing of the sheet is lost.

**The kind of a column comes from all its cells.** Only numbers: `number`, or `integer` when each one is whole and a browser holds it. Each other column is `text`, and its numbers are texts with all their digits. Thus a client can trust the kind, as for R. The price is one walk over the cells of the asked columns. A workbook stores each number with 64 bits, thus a number above 2^53 is the stored one, as `number`. It never had more digits.

**An error is a missing entry.** The library gives nothing else. A wrong number cannot come out of it.

**A long duration of an ODS file stays the text of the file.** A conversion would also change a text that looks like one, because the library does not tell the two apart. The text is exact.

**A time has no zone.** Excel stores none, thus a time is `2026-01-31T12:00:00` with no `Z`. A time of a day is `08:30:00`. A duration is in hours, `30:00:00`.

**Hidden sheets are in the facts.** The person has the file, and a hidden sheet can hold the data of the others. A sheet with no cell is not in the facts, and a chart is not.

**A part of the shared code moves.** The JSON of rows with its bound of 5 MB is now a function that takes any cells, and both formats use it.

## Risks / Trade-offs

- [A negative time in an Excel file shows as another time] → The library hides the stored number, thus the reader cannot find it. Excel shows `####` for most of them. The contract says it. A fix belongs into the library.
- [A cell shows empty where Excel shows `#N/A`] → The contract says it.
- [A sheet with a title above its table has letters as names, and its numbers can be text] → Nothing is lost. A viewer can offer a row as the names later.
- [A stray cell far away, or more than some 10,000,000 cells, ends the process] → Only this read fails, with `unsupported`. The bound of 256 MiB finds most of them first.
