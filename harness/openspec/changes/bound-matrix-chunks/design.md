# Design

## Context

The decoder has 1 GiB of address space, and some 646 MiB of it are free before the first read. The bound of 512 MiB counts the bytes that a read fetches. A chunk can be much larger after HDF5 unpacks it.

### Measured on a laptop, 2026-12-24, with no bound for a chunk

56 random matrices: dense, by cell, and by gene, with and without shuffle, with more and less noise, and one chunk of 90 to 512 MiB for each array. What the memory must hold was from 318 to 1,106 MiB, by the rule below.

- Each read up to 648 MiB gave the gene.
- Each read from 652 MiB failed, and the facts had promised the gene.

## Decisions

**The rule for the memory of one chunk** is the sum of:

- the packed bytes two times, because the plan has them and HDF5 copies them
- the buffer of the gzip of HDF5. It starts with the packed size and doubles until the chunk fits. Thus it can be nearly two times the chunk. Another compression needs the chunk one time
- the chunk one more time for a shuffle, which 10x files have
- the chunk one more time for a matrix by cell, because a read takes the whole chunk out of HDF5

**The bound is 640 MiB,** 1 % below the largest read that worked, because the free memory can differ a little. With it, 42 other random matrices gave the gene for each promise of the facts, and `too-large` for each other one. A chunk of the file above 512 MiB unpacked is always refused. Columns and maps have this bound too, and the dense reads above it failed.

**The facts and the read use the same rule.** `parts_of` gives 0 parts, and a read of a gene asks it first. Maps and columns never ask it, thus the index of a matrix cannot stop them.

**The index is only read when it can change the answer.** Six times the chunk is more than each sum above. A chunk that is not in the file has only the fill value, and needs no memory.

**A matrix by cell unpacks at most 128 MiB of each array at a time,** or one chunk. Before, the pieces of a read counted only packed bytes, thus chunks that pack very well came together.

**The indices keep their type.** The reader compared them as 8-byte numbers. A check of the bounds needs no copy.

## Risks / Trade-offs

- [A matrix by cell that has the same gene many times in one cell] → The places of the gene can need more memory than the rule says. No writer makes it, and only this read fails.
- [Another version of HDF5 can use its memory in another way] → The tests have chunks near the bound for each layout.
- [A chunk whose own filter mask leaves out the shuffle] → The rule counts the shuffle for it, and can refuse a gene that fits. No known writer of these files sets such a mask.
- [More than some 30,000,000 rows in the pointers of a sparse matrix] → The reader makes them 8-byte numbers, as before. The rule does not count this copy.
- [A matrix by cell with one index chunk of some 47,000,000 entries or more, beside much smaller chunks of 8-byte values] → A gene can fail although the facts promise it. In 36 random files with unequal chunks, two did. No known writer makes such a file.
