# Proposal

## Why

Many studies of single cells come as an object of R: a Seurat or a SingleCellExperiment object in an RDS, RData, or H5Seurat file. No browser can read them, thus a person sees nothing of such a file until an agent converts it.

## What Changes

- The data reader opens H5Seurat, RDS, and RData files.
- A Seurat or a SingleCellExperiment object feeds the viewer of cells that exists: maps, columns, regions, and genes.
- New viewer `table`: a data frame or a matrix, with a read of some columns of some rows.
- New viewer `summary`: each other object of R, as a list of its parts with their types and sizes.
- The decoder of an R file has a memory limit of 3 GiB, because such a file has no index. Each other decoder keeps 1 GiB.
- The service starts only as many reads as the memory of its machine holds. A read of R waits for room, and it ends no other read.
- The contract of the reader gets the two viewers and their reads. This adds to the contract and changes nothing in it.

## Capabilities

### New Capabilities

- `data-reader-tables`: the facts and the rows of a table, and the summary of a file that has no other viewer

### Modified Capabilities

- `data-reader-cells`: the files that feed the viewer of cells, and the bound of a file with no index
- `data-reader-access`: the memory limit of each format, and the room for reads at the same time

## Impact

- Code only in `images/data-reader/`. No new dependency in the image. The tests get `rdata` as a second library, and small files that R wrote.
- A deployment needs 3 GiB and a share for the service on a machine that reads R files. More memory gives more reads at the same time, up to 8. Nothing is deployed yet.
- The first app must accept the shapes of `table` and `summary`.
