# Proposal

## Why

HDF5 unpacks a whole chunk of a matrix for one gene. When a chunk is too large for the memory of the process, the facts promise the gene, and the read then ends with `unsupported`. The word is wrong, because the file is right, and a person sees a gene that cannot open.

## What Changes

- The facts give `featureParts: 0` when a chunk of the matrix does not fit into the memory of a read. A read of a gene is then `too-large`, before its bytes are fetched.
- A matrix by cell needs less memory for a read, because the reader no longer makes a second, larger list of its indices, and unpacks fewer chunks at the same time.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `data-reader-cells`: the bound for one feature also counts the chunks of the matrix.

## Impact

- `images/data-reader`: the reads of HDF5 and of the matrix. The answers keep their form, and `CONTRACT.md` already gives the meaning of 0 parts.
- No new setting, no new dependency.
