# Tasks

## 1. The image of a file

- [x] 1.1 Add `openreadout` with a fixed version and `pillow` to the image, and `tifffile` with `imagecodecs` to the tests. Verify: `dev.sh image` starts, and the size of the image is in the pull request.
- [x] 1.2 Write the facts of a TIFF: the images, their names and kinds, the levels, the pixel size, and the channels. Refuse each kind and each color that decision 1 does not name. Verify: tests for each scenario of "The facts of an image file" and "No wrong picture", first red.
- [x] 1.3 Read the tiles of a level of the file. Verify: each value is equal to `tifffile` for each type, compression, order of bytes, plane, time, and channel, through HTTP in the locked process with 1 GiB.
- [x] 1.4 Bound the waits for the storage and the blocks that a decoder keeps. Verify: 3,000 small planes open, 700 large ones give `too-large` and not `storage_failed`, and each test of the cells passes with no change.
- [x] 1.5 Make the tiles of an added level. Verify: each value is equal to the mean that numpy gives for the whole plane, at each edge, for each type, and a plane at the bound of 480 MiB and a strip at the bound of 64 MiB open in the lock.

## 2. The contract

The first app accepts the shape before 2.1.

- [x] 2.1 Write the facts and the read into `CONTRACT.md`, and check the read at the entry. Verify: tests for each wrong form of a request, for a place that the image does not have, and for the bound of an answer.
- [x] 2.2 Write the reads of an image into `warm.py`, the log line, and the README. The warm process reads no pixels. Verify: each read works in the locked process, also on a machine with 16 processors, and no name from a file is in the log.

## 3. The proof

- [x] 3.1 Tests with broken and hostile files: a TIFF that is cut at each place, a chain of pages with a loop, wrong counts and places of strips, a very large size with no pixels, and a compression that unpacks without end. Verify: each gives `unsupported` or `too-large`, and a good file still opens beside them.
- [x] 3.2 Read a flat image of 8,192 x 8,192 pixels with 3 channels, and one real OME-TIFF and SVS file, through the service on a laptop with the simulated storage. Verify: the pull request has the times of the facts, of the first picture, and of a view, and the memory.
