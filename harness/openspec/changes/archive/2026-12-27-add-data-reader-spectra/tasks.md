# Tasks

## 1. The viewer

- [x] 1.1 Take the reads `scans`, `spectrum`, and `ion` in the request. Verify: tests for wrong requests give `bad_request`.
- [x] 1.2 Read a run. Verify: tests, first red, for each scenario of "The facts of a run", "The scans of a run", "The points of a spectrum", "One ion over the run", and "The bounds of a run", through HTTP in the locked process with 1 GiB.
- [x] 1.3 Write the reads, the limits, and the selection into `CONTRACT.md` and `README.md`. Verify: the client of the tests knows only the contract.

## 2. The proof

- [x] 2.1 Hostile files: each scenario of "No wrong spectrum", each format cut at many places, and wrong bytes. Verify: a good file still opens beside them.
- [x] 2.2 Compare a real run in mzML and in Thermo with a second library through the service, with the simulated storage. Verify: the times and the memory are in this design.
