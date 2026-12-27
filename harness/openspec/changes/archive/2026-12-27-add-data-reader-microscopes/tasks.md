# Tasks

## 1. The formats

- [x] 1.1 Write small CZI, ND2, and LIF files with known pixels for the tests. Verify: `czifile`, `liffile`, and `nd2`, which are not in the image of the tests, read the known pixels of each.
- [x] 1.2 Read one channel at a time in `_tiles`, and cut the tiles from it. Verify: each test of the TIFF passes with no change.
- [x] 1.3 Open CZI, ND2, and LIF by their first bytes, with the bound of a plane and the refusal for one image. Verify: tests, first red, for each scenario of "The images of a microscope file", "One image that does not open", "The bound of a whole plane", and "No made pixels in a microscope file", through HTTP in the locked process with 1 GiB.
- [x] 1.4 End the walk over the blocks of a CZI. Verify: the test with 700 blocks is red before, and needs at most 10 requests after.
- [x] 1.5 Open NDPI. Verify: tests for each scenario of "A Hamamatsu slide", and a kind of TIFF with no test is still refused.
- [x] 1.6 Write the formats into `CONTRACT.md` and `README.md`. `warm.py` needs no new file, because the library is one file and the TIFF there loads it. Verify: each format opens in the locked process, and the log line has its format and no name from the file.

## 2. The proof

- [x] 2.1 Hostile files: each format cut at many places, sizes and counts that lie, and a frame that unpacks without end. Verify: each gives `unsupported` or `too-large`, and a good file still opens beside them.
- [x] 2.2 Compare real public files of each format with the second library through the service, with the simulated storage. Verify: the pull request has the times of the facts, of the first picture, and of a view, and the memory.
