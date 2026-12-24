# Design

## Context

The reader opens H5AD from AnnData 0.7 and later, where `obs` and `var` are groups with one array for each column. Files from before are `unsupported`.

The layout before 0.7, from two public files (`kang_2018.h5ad`, and `v0.5.0/adata.h5ad` of the AnnData archives) and from AnnData 0.6.22 that ran for this change:

- `obs` and `var` are one array of records each. The first field is the index. Its text has a fixed or a variable length.
- A column of groups is a field of codes, with -1 for a missing entry. Its names are in `uns/<column>_categories`. The writer stores each text column with a repeat in this form.
- When `obs` and `var` have a column of groups with one name, the writer keeps only one list of names, the one of `var`. AnnData then gives wrong names for the cells, or none.
- A sparse matrix has `h5sparse_format` (`csr` or `csc`) and `h5sparse_shape` in place of `encoding-type` and `shape`. A dense matrix is the same.
- `obsm` is an array of records whose fields have an axis of their own (0.5), or a group as today (0.6.22).

### Measured on a laptop, 2026-12-24, with a storage of 20 ms and 625 Mbit/s

| Read | `kang_2018.h5ad`, 24,673 cells | a made file, 1,000,000 cells, no compression |
| --- | --- | --- |
| facts | 0.2 s, 1 MB | 0.1 s, 0.3 MB |
| map | 0.3 s, 7 MB | 3.0 s, 216 MB, with 293 MB of memory |
| column | 0.3 s, 3 MB | 3.1 s, 163 MB, with 382 MB of memory. The records have 121 MB, and the names of the cells the rest |

## Goals / Non-Goals

**Goals:**

- The same facts, maps, columns, and genes as from a new file, and never a wrong name of a group.

**Non-Goals:**

- `raw.X` and `raw.var`. The reader does not read `raw` of a new file either.
- Zarr, and the layouts of other programs.

## Decisions

**A field of records is an array.** `hdf5.py` gets one small type, `Field`, with the shape and the type of numbers of one field. `Hdf5.load` accepts it, and each check that exists for an array (one axis, the count, the kind, the bounds) works on it with no second path. The storage gives the whole records, because the bytes of the fields are not apart. When a record has text of a variable length, `h5py` also reads the text of each record, for each field. The bound of 512 MiB for a read counts all of it. A reader of our own for the records would save this, and it is not worth its code: see the numbers below. An alternative was to write the old tables into a new file in memory first. It needs all columns for each read.

**Codes and their names travel together.** The code for a column took the older `__categories` as one more parameter, and the list of genes did not have it. Now a table gives a coded column as `codes` and `categories`, the same form that a new file has as a group. The parameter goes away, and the genes of the 0.7 layout become right.

**A name in both tables is not a column.** When both tables have a field of whole numbers with one name, and `uns` has names for it, nobody can say whose they are. The reader leaves the column out, in the facts and for the reads. The codes as numbers would look like a measurement, and the names can be wrong.

**A chunk is a bound too.** HDF5 unpacks a whole chunk for one narrow field. Thus a column, a map, or a list whose unpacked chunk is above 512 MiB is `too-large`, before its bytes are fetched. The matrix keeps its own bounds, thus a file with a very large chunk there still has its facts. Text of a variable length has no size before it is read. Its stored bytes count for the bound, and the memory of the process is the last limit.

**The content selects the layout, table by table.** A file can have records for `obs` and a group for `obsm`. No version number is in these files.

## Risks / Trade-offs

- [A map in an array of records needs the bytes of all maps] → For 1,000,000 cells with 50 principal components as f8 this is some 400 MB with no compression. The bound of 512 MiB counts the stored bytes of the records, and, apart from this, the unpacked bytes of the one field. Above it the read of a map is `too-large`, and the columns still work.
- [A person can name a list in `uns` `<column>_categories` for another purpose] → The name is the only mark of the format, and AnnData takes each such list for the names of the groups and removes it from `uns`. A number outside of the list gives `unsupported`, not a wrong name.
