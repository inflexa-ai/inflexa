# Design

## Context

- `workspace/table-columns.ts` is the one place that decides the columns of a table, and it knows delimited text only.
- `input-scan/parquet-header.ts` reads the footer of a Parquet file and decodes it in a decode worker, with a deadline of 5 s for each file. It reads through the port of the host only. A registration reads the directory of its own step from the disk.
- A crafted footer can take each read to its deadline. `list-artifacts.ts` thus has its own limit of 30 s for all the headers of one call, and reads one header at a time.
- A decode past the memory of its worker ends only the worker. The kernel can still stop the whole process after an overshoot. Thus a profile that runs again after a stop during its readouts skips the Parquet readout in the host (`data-profile-init`).

## Goals / Non-Goals

**Goals:** one function for the columns of a table, one reader of a Parquet header, and one bound for many headers.

**Non-Goals:** the names inside `.h5ad`, the columns of a dataset folder, a backfill of old items, and a Parquet file with another extension.

## Decisions

1. **The reader of a Parquet header takes the read of the footer as a parameter.** `footerThrough` reads through the port, and `footerBelow` reads from the disk below a root and refuses a file that changes between two reads. The decode, its slot, and its deadline exist one time. Alternative: a registration that reads through the port. The registration reads its own directory from the disk for delimited text, and this change keeps that.
2. **`readParquetHeaders` reads many headers**: one at a time, thus at most one decode slot for a caller, and 30 s for all of them. The listing of a report session uses it too, and its own loop and limit go. Past the limit, the other files have no columns, and the log says so one time.
3. **The format is a case inside `table-columns.ts`.** `isTableFile` accepts a delimited and a Parquet name. Each format gives its names to one function that drops the empty names, and keeps the first names, at most `MAX_TABLE_COLUMNS` of them and at most `READOUT_PREFIX_BYTES` of UTF-8 for all the kept names together. The names of a delimited table come from a prefix of that size, thus the second bound changes nothing for them. A Parquet footer can hold names of many megabytes, thus the count alone does not bound an item.
4. **The harness reads the header of a Parquet file with its own walk over the footer**, `parquetColumns` in `report-model/parquet-footer.ts`, which already walks the footer to check it. The walk reads the bytes once, and it keeps at most 10,000 names and the count of all columns. The reader library makes an object for each element, and it copies the path of each nested element. Thus a footer of 1 MiB with 500 nested groups takes it past the 512 MiB of a decode worker, and an overshoot can stop the whole process. A step or a profile that runs again would then read the same file again. With the walk, footers of 16 MiB of each measured shape take at most 125 MiB under Bun and Node, thus no recovery needs a flag. A read of the rows still uses the library. Alternatives: a smaller cap, which does not bound the nested case, or a step of the workflow that records the start of the read, which changes the body of the step workflow.
5. **The registration gives the columns by the path of the entry.** It runs in the body and not in a step, thus no checkpoint holds them. The notes of the step take them from there.
6. **A file of a session has no Parquet case.** A chat and a report session write text and images only.

## Risks / Trade-offs

- [A full decode queue uses the 30 s of a registration] → the items land with no columns for the rest, and the log says so. The step completes.
- [The walk and the library can disagree about a damaged file] → a test compares the two on each fixture, and the walk refuses a schema whose counts do not agree.
