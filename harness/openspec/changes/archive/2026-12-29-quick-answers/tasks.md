## 1. The data reader

- [x] 1.1 The read `aggregate` with the filters of a view of cells
- [x] 1.2 Many features in one pass of the matrix
- [x] 1.3 The contract and the tests against AnnData
- [x] 1.4 The same question over the rows of a table, with DuckDB for Parquet and text files

## 2. The harness

- [x] 2.1 The port of the host: a read of the data reader for a file that the session can read
- [x] 2.2 The script tool `measure_rows`: it adds the parts, and it gives means and shares, the file, its version, and "exact"
- [x] 2.3 The own small share of the reads: 2 at a time for one host process
- [x] 2.4 The eval cases: cells of each type, a gene by cluster, the circled cells, the significant genes of a table

## 3. The CLI

- [x] 3.1 The grant for the agent: `cli/openspec/changes/answer-the-questions-of-an-agent`
