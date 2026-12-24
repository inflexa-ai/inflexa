# Proposal

## Why

Many results and most tables from a paper come as Excel files. A browser would have to load and unpack a whole workbook of a stranger to show its first rows. The data reader already gives a viewer the rows of a table for files of R, in a locked process. It can do the same for a workbook.

## What Changes

- The reader opens workbooks: XLSX and XLSM, XLSB, XLS, and ODS. The facts name the viewer `table`, with one table for each sheet that has a cell.
- The first row gives the names of the columns when it looks like a row of names. Otherwise the columns have the letters of Excel, and the first row is data.
- The requests and the answers of the viewer `table` do not change.
- A new library in the image: `python-calamine` (MIT, 1.2 MB). It reads all these formats in Rust, and has no dependency of its own.
- Two leftovers of the images: a wrong count in a comment, and a missing test for pages with no tags and for BigTIFF.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `data-reader-tables`: the facts and the values of the sheets of a workbook, and its bounds.

## Impact

- `images/data-reader`: a module for workbooks, the dispatch by content, the warm start, `CONTRACT.md`, `README.md`, and one dependency.
- A viewer that draws `table` for R draws a workbook with no change.
- No new setting, no change of the memory of a read.
