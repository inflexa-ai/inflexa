# Tasks

## 1. The stream of R

- [x] 1.1 Make the files of the tests with R in a container: each object of the design, each compression, a function with byte code, and the values that R prints. Keep them small, with the script beside them. Verify: the script makes the files again, and they are below 300 kB together.
- [x] 1.2 Write the reader of the stream: the unpack in order, the index, the skip of the arrays that a read does not need, and the values. Verify: it ends at the last byte of each file, and each value is equal to `rdata` and to R.
- [x] 1.3 Write the checks of decision 3. Verify: tests that change each length, count, and reference of a file, cut it at each place, nest it 100,000 times, and unpack it without end. Each gives `unsupported` or `too-large`, with bounded memory and time, and never another value.

- [x] 1.4 Give each format its memory limit from the name in the grant, refuse a content that does not match, and count the memory of the reads that run. Verify: tests for the scenarios of "The reads fit the machine" and "The name and the content agree", with a machine that the test sets.

## 2. The cells

- [x] 2.1 Split `cells.py` into the viewer and its source HDF5, with no change of an answer. Verify: each test of the first step passes with no change.
- [x] 2.2 Read H5Seurat. Verify: the maps, the columns, and two genes are equal to the values of R.
- [x] 2.3 Read Seurat objects with both kinds of assays, and SingleCellExperiment. Verify: as 2.2, and a map with half of the cells in another order, an assay in parts, and two studies in one file.

## 3. The table and the summary

The first app accepts the shapes before 3.1.

- [x] 3.1 Write the facts and the rows of a table, and the summary, with their place in `CONTRACT.md`. Verify: tests for each type of a column, an unknown class, long texts, two equal names, and the bound of the cells, with the values of R.
- [x] 3.2 Write each kind of read into `warm.py`, and the new limits into the README. Verify: each read works through HTTP in the locked process.

## 4. The proof

- [x] 4.1 Read a generated Seurat object of 50,000 cells through the service on a laptop, with the simulated storage. Verify: the pull request has the times of the facts, a map, a column, and a gene, and the memory.
