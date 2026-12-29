# Tasks

## 1. The formats

- [x] 1.1 Write the reads and the fields into `CONTRACT.md`. Verify: the client of the tests knows only the contract.
- [x] 1.2 The new library `pyreadstat`. Verify: its license, its size in the image, and that it reads public files of each program in the locked process.
- [x] 1.3 The four kinds of images. Verify: tests for each kind, and a real file of each kind against a second library.
- [x] 1.4 MGF. Verify: the values of real files are the ones of `pyteomics`.
- [x] 1.5 The matrix folder and the made map of 10x. Verify: one study as a folder and as HDF5 gives the same answers.
- [x] 1.6 FCS. Verify: the values of real files are the ones of FlowKit after the same steps.
- [x] 1.7 SAS, SPSS, and Stata. Verify: a file of each program with a date, a label, and a missing value.
- [x] 1.8 COOL and MCOOL. Verify: the values are the ones of `cooler`, with and without the weights.

## 2. The proof

- [x] 2.0 Measure the map and a gene of a large public matrix folder through the service, with the simulated storage. Verify: the times and the largest size within 20 s are in the design.
- [x] 2.1 Hostile files: each format cut at many places, and wrong bytes. Verify: a good file still opens beside them.
- [x] 2.2 The image with the lock: each format opens in the container. Verify: `dev.sh image` and the tests.
