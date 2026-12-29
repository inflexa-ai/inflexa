# Tasks

## 1. The fold of the log

- [x] 1.1 Add `read` and `writeDocument` to `ProvLogStore` with their contracts, and to the fixtures that give a store. Verify with the typecheck
- [x] 1.2 Write `foldLog` in `src/provenance/snapshot.ts`: the pages, the checks of each leaf, the last entry, and the limit of the memory. Verify against the in-memory log of the kernel: one entry, more than one page, a divided entry, a gap after the last entry, only gaps, and an append during the read
- [x] 1.3 Verify each refusal of N1, N2, and N8 with its own test and its own reason

## 2. The snapshot in the recorder

- [x] 2.1 Make the snapshot in the loop after the quiet time: the document, the signed record, and the append. Verify the scenarios of "A quiet analysis gets a snapshot" with a short quiet time, also a fact that comes while the snapshot is made (N4) and a record with another `dialect` in the log (N3)
- [x] 2.2 Verify the two relations of the verifier of the kernel: the leaf hash of the record is the one of the log, and the digest is the one of the fold of the kernel through that leaf
- [x] 2.3 Verify N5, N6, N7, and N9: the order of the calls, a read that hangs, a stop between two pages, and a host and a signer that throw
- [x] 2.4 Compare the constant of `dialect` with the range in `package.json`, in a test

## 3. The measurement

- [x] 3.1 Measure one snapshot of 3,343 and of 20,000 entries through the recorder: the time, and the longest stop of the event loop. Correct the numbers of the design
