# Design

## Context

See `proposal.md` for the reason, and the design of `2026-12-23-add-data-reader` for the service, the lock, the grant, and the order of the formats. This change is its step 2.

R writes an object as one stream (`saveRDS`, `save`), mostly inside of gzip. The stream has no index, and the length of a text is only in front of it. H5Seurat is HDF5 with another tree.

### Measured on a laptop, 2026-12-23

Real objects from R 4.6.2 with SeuratObject 5.4.0 and SingleCellExperiment 1.36.0, and three public files.

| What | `rdata` 1.1.0 | an index over the bytes |
| --- | --- | --- |
| 1,000,000 names of cells | 4.2 s, 350 MB | 0.06 s, and 0.2 s more for the texts |
| what it loads | pandas and xarray, only to parse | nothing |

- A Seurat object holds the names of its cells several times: in each layer, each reduction, and the table of the cells.
- 50,000 cells with 800 numbers each in two layers are 923 MB unpacked. They unpack in 1.0 s, and the index takes 0.01 s. A study of 100,000 cells is thus, by estimate, 2 to 4 GB unpacked.
- The index ends at the last byte of 21 of 22 files. The other one is the text form (`ascii = TRUE`).

## Goals / Non-Goals

**Goals:** the viewer of cells for Seurat and SingleCellExperiment, a table for a data frame, an honest summary for the rest, and never a wrong number.

**Non-Goals:** a run of R code, the promises and the byte code of functions, the text form of R, Seurat objects before version 3, numbers that an object keeps in another file (`DelayedArray`), a stored copy, and a change of a file.

## Decisions

### 1. An own small reader of the R stream, and not `rdata`

The design of the first step named `rdata` (MIT). The measurement changed this: 5,000,000 names, which is one large Seurat object, would take the 20 seconds of a whole read. `rdata` also keeps each array in memory, and its image needs pandas and xarray.

The own reader walks the stream one time. For each part it keeps the kind, the place, the length, and the attributes, and makes no value. A read then makes the arrays and the texts that it needs. The format has about 30 kinds of parts, and R documents them ("R Internals", serialization).

- `rdata` and R itself stay the two references of the tests. The files in the tests come from R, with the values that R printed.
- A kind that the reader does not know ends the read with `unsupported`, because the place of the next part is then unknown.
- The byte code of a function is a known kind: a count of shared parts, a vector of codes, and a list of constants. A constant is byte code again, a call or a list with its own marks for shared parts (`BCREPDEF`, `BCREPREF`), or a normal part. The reader walks this form and keeps nothing of it, because a Seurat object can hold a function in its log of commands. Another mark inside of byte code gives `unsupported`.
- Alternative: `rdata` with a filter. Its parser makes the objects before a filter can see them.
- Alternative: R in the image. It runs code of a file (promises, active bindings), and it is some hundred MB.
- `pyreadr` stays out because of its license (AGPL-3).

### 2. The reader drops what a read does not need, while it unpacks

The names of the slots of an S4 object come before their values. In a read of the facts, a map, a column, or a name, the arrays of numbers below the slot `assays` are skipped and take no memory. A read of a gene keeps them, up to the memory limit. Above it, only the gene is refused, and the facts already give 0 parts. The slots `scale.data`, `graphs`, `neighbors`, `images`, and `tools` are skipped in each read, because no read needs them.

The newer assay of Seurat keeps its layers in a list, and R writes the names of a list after its values. Thus the reader cannot know which layer is `scale.data` when it goes by. A dense layer that ends after the first 1 GiB of the stream is left out, because it is nearly always the scaled numbers. When the normalized layer itself is such a dense one, the facts give 0 parts. A smaller object keeps each layer.

The service fetches the file in order, some ranges at a time, and the decoder unpacks each piece as it comes. R writes gzip, bzip2, xz, and no compression. Newer versions can write zstd, which Python 3.13 cannot unpack. It gives `unsupported` with the reason `compression`.

### 3. Each number of the file is checked before it is used

The class of the defect: a length, a count, a depth, or a reference that the file declares. Each one goes through one function, which compares it with a bound before memory is taken or a position moves.

| Value | Bound |
| --- | --- |
| the file | 512 MiB, before the first range |
| the unpacked stream | 8 GiB. Each call of a decompressor gets the largest output that it may make, 8 MiB, before it runs. The dictionary of xz has a memory limit of 128 MiB |
| a length | what the rest of the unpacked bound can hold, and the bytes must come before the entries count |
| what stays in memory | 2 GiB, inside of the 3 GiB of a decoder of R |
| the count of parts | 2,000,000 |
| the depth | 200, by a counter and not by the stack |
| a reference to an earlier part | only one that exists |
| `dim`, `p`, `i`, levels of a factor | the checks of the first step: the form, the bounds, and the order of the whole array before its first use |

The bounds are constants in `limits.py`. The reader runs only in the locked process.

### 4. The memory limit belongs to the format, and the reads fit the machine

A decoder gets 1 GiB, and 3 GiB only for a file with a name of R (`.rds`, `.rdata`, `.rda`, in any case). The service knows the name from the grant, before it starts the decoder. The decoder refuses a content that does not match, thus an H5AD file never gets 3 GiB, and an H5AD read above 1 GiB shows as the defect that it is.

The service counts the memory of the reads that run. The room is the memory of the container or of the machine, the smaller one, less 512 MiB for the service. A read takes its limit and 128 MiB for the ranges on their way. The queue is in the order of the arrival, thus small reads do not hold back a read of R without end.

| Memory of the machine | Reads at the same time |
| --- | --- |
| 2 GiB | 1 small read, and no R file |
| 4 GiB | 3 small reads, or 1 of R |
| 16 GiB | 8 small reads, or 4 of R |

A request that finds no room for 5 seconds gets 503 `busy` with `Retry-After`, and no process is started for it. Thus the machine never runs out of memory because of the count of the reads.

### 5. One interface for the viewer of cells, two sources

`cells.py` has the sample, the region, the facts, and the search. Today it also opens HDF5. This change splits it: a study is a list of parts, each with its maps, columns, names, and matrix as functions. `cells_hdf5.py` makes them from HDF5, with the new tree of H5Seurat, and `cells_r.py` from an object of R. The formulas of the sample exist one time.

- **Names decide in Seurat.** A reduction or a layer can have other cells than the study, or another order. The reader matches the names, as R does. Two equal names in one list give `unsupported`. H5Seurat keeps no names for a reduction, thus one with fewer cells is no map. SingleCellExperiment keeps its parts in one order, and R gives them the names of the object. Thus the place decides there, and an object with no names of cells still opens.
- **Which numbers:** Seurat: the active assay, its layer `data`, else `counts`. SingleCellExperiment: `logcounts`, else `counts`. A layer in parts (`data.1`, `data.2`), a dense or a delayed matrix with no numbers in the file: 0 parts.
- The matrices of R are genes x cells, stored by column. This is the layout "by cell" of the first step. The class for it works on an array in memory, thus it has no parts: `featureParts` is 1.
- An RData file with one study of cells and other objects opens as cells. With two studies it gives the summary, because the viewer has one set of cells and the reader must not choose.

### 6. A table is JSON, in windows

A grid shows some hundred rows. The answer is JSON, with one list for each column. The request is `{ kind: "rows", table: string, columns: number[], from: number, count: number }`. The places of `columns` and `from` start at 0. The answer is `{ from, count, columns }`, where `count` is the rows that the answer has, and `columns` has one list for each asked column, in the asked order. A window has at most 200,000 cells and 5 MB. A row that alone is above 5 MB gives `too-large`, thus a client never asks for the same rows without end. JSON has no infinite number, thus these are the texts `Infinity`, `-Infinity`, and `NaN`, which `Number()` of JavaScript reads.

Each read unpacks the file again. Thus an app must read the visible rows and not the whole table of a large file.

A class changes what the numbers of a column mean. The reader knows: factor, `Date`, `POSIXct`, `integer64`, and plain vectors. The whole class must be one of these: a more exact name in front of a known one can change the meaning, thus it is unknown. Each other class gives the text `<class>` in each entry. A sparse matrix has no table, thus it gets a summary.

## Risks / Trade-offs

- [The own reader can have a defect that `rdata` does not have] → Each file of the tests is read by both, and compared with what R wrote. The reader must end at the last byte of the stream.
- [Real objects have parts that my files do not have] → The three public files, a function with byte code, and a refusal with a clear reason. The log line counts the refusals.
- [A study of 100,000 cells can need 10 seconds for each read] → The log line shows it. The hint of the app is H5AD, which an agent can write.
- [An R file needs a machine with 4 GiB] → The README gives the table above. In a cloud each read has its own machine, thus its memory setting decides if R files open.
- [The first app is not ready for `table` and `summary`] → It accepts the shapes before the contract is fixed. The viewer of cells does not wait for it.
