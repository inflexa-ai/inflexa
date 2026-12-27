# Tasks

## 1. The slide

- [x] 1.1 Give a decoder more than one file. Verify: tests, first red, for each scenario of "The files that a read can use".
- [x] 1.2 Write small slides with known pixels for the tests: colors and fluorescence, a plain and a packed table of places, no table, and a level with many photos in one picture. Verify: OpenReadout reads each one from the disk, with the same pixels in the full image.
- [x] 1.3 Read a slide. Verify: tests for each scenario of "A slide in a folder", "The photos of a slide", "A slide that is not complete", and "The storage of a slide", through HTTP in the locked process with 1 GiB.
- [x] 1.4 Write the format and the grant of a slide into `CONTRACT.md` and `README.md`, and let the host of the tests give such a grant for a laptop. Verify: `dev.sh serve` shows the facts of a real slide.

## 2. The proof

- [x] 2.1 Hostile slides: each file cut at many places, wrong bytes in the settings, the index, and the table of places, and a picture that unpacks to another size. Verify: each gives `unsupported` or `too-large`, or the pixels that the file now describes, and a good file still opens beside them.
- [x] 2.2 Compare the real public slides with OpenReadout through the service, with the simulated storage. Verify: the times of the facts, of the first picture, and of a view, and the memory are in `design.md`.
