# Tasks

## 1. The reader of Parquet headers

- [x] 1.1 `parquet-header.ts`: the read of the footer is a parameter, with one realization over the port and one over the disk. `enrich.ts` uses it, and `enrich.test.ts` stays green.
- [x] 1.2 `readParquetHeaders`: one header at a time, one limit of time, one warning for the rest. `list-artifacts.ts` uses it and loses its loop. A test gives a limit that ends, and `list-artifacts.test.ts` stays green.

## 2. The columns of a table

- [x] 2.1 `table-columns.ts`: the format is a case, with one bound of the names. The red test of the registration (`gives a search the columns of a Parquet table that a step wrote`) becomes green.
- [x] 2.2 The registration gives the columns of its entries, and the notes of a step take them. Tests: a wide file, a broken file beside a correct one, a group of Parquet tables, and notes that read no file.
- [x] 2.3 `parquetColumns` reads the header in one pass over the footer, in its own decode task. Tests: the fixtures against the library, a nested column, a footer that nests deep, more than 10,000 columns, more rows than 32 bits, refused footers, and a profile with a table, a group, and a broken file.

## 3. Checks

- [x] 3.1 Measure the registration of a step with 1, 50, and 200 Parquet tables.
- [x] 3.2 `bun run build`, the typecheck, the lint, and the format of the harness, and the typecheck of the CLI and of `evals/`.
