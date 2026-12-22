# Design

## Context

See `proposal.md` for the reason. The formats ran in the production sandbox image over the catalog farm: a table of 2,000 and of 1,000,000 rows, and two real AnnData objects (2,638 and 24,673 cells), each written and read from Python and from R.

| Format | Write | Read in Python | Read in R | Size |
| --- | --- | --- | --- | --- |
| CSV, 1 M rows | 3.9 s | 0.93 s | 14.0 s | 120 MB |
| Parquet, 1 M rows | 0.19 s | 0.05 s | 0.02 s | 46 MB |
| h5ad gzip, 24,673 cells | 1.6 s | 0.33 s | 1.3 s | 38 MB, 1 file |
| AnnData-Zarr, 24,673 cells | 0.46 s | 0.15 s | no reader | 37 MB, 78 files |

## Goals / Non-Goals

**Goals:**

- One rule with its reason, in the one place that each step agent reads.
- Each harness reader of a table reads what the agents write.

**Non-Goals:**

- A Zarr store as one item, and the column names of a Parquet file in the file index. The work on the item record owns both.
- A conversion of a vendor imaging format, and a convert action in a client.

## Decisions

**`.h5ad`, not AnnData-Zarr.** The sandbox has no R package that reads a Zarr store. `reticulate` finds no Python unless a script sets `RETICULATE_PYTHON`. With it, R holds a Python object, and the conversion of the test object to a `SingleCellExperiment` failed. A Zarr store has the size of a gzip `.h5ad`, and it adds 78 to 119 files to the outputs of a step, each one an artifact. Alternative: name Zarr for large objects. Rejected until R reads it and a store is one item. OME-Zarr has the same limit in R, and no agent writes images today except through `spatialdata`, which selects its own store. Thus the rule does not name it.

**The rule is in the prompt, the content is in the skills.** The root `CLAUDE.md` says that a skill gives the key columns and never a format. Alternative: change `CSV` to `Parquet` in each skill. Rejected, because the format then has many owners.

**The decompressors of `node:zlib`.** The runtime holds gzip, brotli, and zstd. Alternative: `hyparquet-compressors`. Rejected, because it adds a dependency for the same codecs. A page that declares no size, or more than 64 MiB, does not decode, and the decode worker bounds the memory of the whole table.

**One function reads the header of a Parquet file.** The input scan and the listing tool use `readParquetHeader`. It reads the footer only, in a decode worker. A listing reads one header at a time, thus it holds at most one decode slot.

## Risks / Trade-offs

- [A person opens a result table and finds Parquet] → The rule keeps CSV or Excel for a table that a person asked for and for a small table whose reader is a person. An agent converts on request.
- [An example script in a `references/` file of a skill still writes CSV] → The evals show if the prompt wins. The examples show the API of a package, not the output contract.
- [LZ4 pages do not decode in the host] → The refusal names the compressions that work. pandas, arrow, and duckdb write snappy by default.
