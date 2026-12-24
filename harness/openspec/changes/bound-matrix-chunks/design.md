# Design

## Context

The decoder has 1 GiB of address space, and some 646 MiB of it are free before the first read. The bound of 512 MiB counts the bytes that a read fetches. A chunk can be much larger after HDF5 unpacks it.

### Measured on a laptop, 2026-12-24, one chunk for each array, with no bound for a chunk

The estimate is the unpacked chunk and two times the packed one, in MiB. By cell, the unpacked chunk counts two times.

| Matrix | Unpacked | Packed | Estimate | One gene |
| --- | --- | --- | --- | --- |
| dense | 510 | 4 | 518 | right |
| dense | 560 | 3 | 565 | `unsupported` |
| dense, with noise | 380 | 104 | 588 | right |
| by gene | 350 | 106 | 562 | right |
| by gene | 370 | 112 | 594 | `unsupported` |
| by cell | 220 | 67 | 573 | right |
| by cell | 240 | 73 | 625 | `unsupported` |

The facts gave one or more parts for each of them.

## Decisions

**One number for each matrix.** It is what the memory must hold for the largest chunk. The packed bytes count two times, because the plan has them and HDF5 copies them. By cell, the unpacked bytes count two times, because a read of one gene takes the whole chunk and not a part of it.

**The bound is 600 MiB.** It is above each estimate that gave a gene, thus no measured file that opened is refused. From 565 to 600 a gene can still end with `unsupported`, as before. A lower bound would refuse files that open.

**The facts and the read use the same bound.** `parts_of` gives 0 parts, and a read of a gene asks it first. Thus no second check is in the reads.

**The packed size is only read when it can change the answer.** It needs a walk of the index. Up to 128 MiB unpacked, the estimate stays below the bound in each case.

**The indices keep their type.** The reader compared them as 8-byte numbers. A check of the bounds needs no copy. This moved the limit by cell from some 190 to 220 MiB.

**Columns and maps keep their bound.** They do not use this number.

## Risks / Trade-offs

- [A matrix by cell that has the same gene many times in one cell] → The places of the gene can need more memory than the estimate. No format permits it, and the read ends with `too-large`.
- [Many chunks that pack very well, side by side] → The windows of a read count packed bytes, as before. This change does not touch them.
