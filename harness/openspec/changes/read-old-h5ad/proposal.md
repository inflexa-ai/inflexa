# Proposal

## Why

An H5AD file that AnnData wrote before version 0.7 is `unsupported`, thus a person sees a card and no map. Public studies still come in this layout, for example `kang_2018.h5ad` with 24,673 cells. AnnData itself opens them.

## What Changes

- The reader opens H5AD files from before AnnData 0.7: the tables are arrays of records, and the matrix has the older names of its attributes. The requests and the answers do not change.
- A column whose groups the file does not name with certainty is not in the facts.
- A defect of the 0.7 layout is fixed: a list of symbols with a repeat is stored as codes, and the reader gave the codes as the names of the genes.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `data-reader-cells`: the layouts of H5AD, and the names of the features that a file stores as codes.

## Impact

- `images/data-reader`: the reads of HDF5 and of AnnData tables, the warm start, and `README.md`.
- No new setting, no new dependency, no change of `CONTRACT.md`.
