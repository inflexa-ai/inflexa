## Decisions

- **The filters are the ones of the `View`.** The agent passes on what the person has open, and the count of the agent is equal to the one of the page. The reader refuses a filter that it does not know, because an answer without it would be wrong with no sign of it.
- **Counts and sums, and no means.** They add up over the parts of a large file, and a mean does not.
- **Filters of columns first, genes second.** A column is small, thus only the cells that pass need a read of the matrix.
- **All genes of a question in one pass.** In a file stored by cell, one gene already needs each stored number. In a file of 1,220,178 cells, 1 gene took 14 s and 25 genes took 17 s, with a peak of 0.7 GB for both.
- **No statistics.** A p value needs a method that fits the study, thus it is work for a run.

- **DuckDB scans Parquet and text files, and nothing else.** It is a new library of the reader (MIT, 62 MB), with `fsspec` (BSD) as the way to its bytes. It runs in the locked decoder with one thread and no temporary file. pyarrow takes 170 MB. A workbook and a table of R are in memory after they open, thus the code of the cells answers for them.
- **The agent never gives SQL.** The reader makes the query from the checked request. A column goes into it by its place, and each value is a parameter.
