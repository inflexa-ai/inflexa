# Tasks

## 1. The service and its lock

- [x] 1.1 Create `images/data-reader/` with the pinned dependencies, the image, and one script for lint, types, tests, and a run on a laptop. Verify: each command of the script passes on a Mac with Docker, and in the workflow.
- [x] 1.2 Write the decoder process: the warm process, the fork for each read, the limits, and the lock, with threads permitted. Verify: tests for external storage, an external link, an open file, a connection, a new program, a crash, an endless loop, too much memory, and a start with no lock.
- [x] 1.3 Write the storage client of the service: ranges in parallel, the version, the full size, one more try, no redirect, and the byte bound. Verify: tests with a real HTTP server for a changed file, an ignored range, a 503, a redirect, a slow answer, and a client that goes away.

## 2. The access

The first host and the first app accept `images/data-reader/CONTRACT.md` before 2.1 and 2.2.

- [x] 2.1 Write the check of the grant and the public keys. Verify: the grant of the shared fixture is accepted, and tests for each case of the spec, with no request to the storage for a refused grant.
- [x] 2.2 Write `POST /read`, the binary answer, the errors, the CORS rule, the places for reads, and the log line. Verify: tests through HTTP for each error, for another origin, and that the line holds no name and no address.

## 3. The cells

- [x] 3.1 Write the facts, the maps, and the columns of H5AD, with both layouts of text. Verify: the values are equal to the values that `anndata` reads from the same invented files.
- [x] 3.2 Write the sample and the region. Verify: the reads agree cell by cell, and a region has each cell of the rectangle.
- [x] 3.3 Write the features: the search, by cell, by gene, dense, and in parts, with a faster lookup in the index. Verify: the same gene is equal in each layout and in each count of parts, and equal to `anndata`.
- [x] 3.4 Write H5MU, Loom, and 10x HDF5. Verify: the invented files give the same cells and genes as the H5AD of the same study.
- [x] 3.5 Test the broken and hostile files: cut, another layout, no cells, a false size, a loop, a very deep tree, and random changes of a valid file. Verify: each gives an answer of the spec, and a good read at the same time succeeds.

## 4. The gate and the proof

- [x] 4.1 Add the workflow of the folder and the entries of Dependabot. The gate builds the image and publishes nothing. Verify: the gate runs on this pull request, and only for changes of the folder.
- [x] 4.2 Write the README: the contract, the settings, the limits, the formats, and what to check before a deployment. Add the image to `images/README.md`. Verify: a person can start the reader on a laptop with it.
- [x] 4.3 Read a generated file of 1,000,000 cells through the service on a laptop, with the simulated storage of the design. Verify: the pull request has the times of the first map, of one gene, and of a region.
