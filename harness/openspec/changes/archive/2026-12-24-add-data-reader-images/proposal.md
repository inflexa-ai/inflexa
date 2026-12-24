# Proposal

## Why

Many images of a microscope or a scanner are one TIFF or OME-TIFF file with no tiles and no small copy. A browser must then fetch the whole picture before it can draw a part of it, and each compression needs its own decoder there. Thus a person sees nothing of a large image until an agent converts it.

## What Changes

- The data reader opens images: OME-TIFF first, and also plain TIFF, BigTIFF, TIFF of ImageJ, and the slide of an Aperio SVS file.
- New viewer `tiles`: the facts of each image of the file, and a read of some tiles of one level.
- An image with no small levels gets them. The reader makes a tile of such a level from the pixels of the file at the time of the read. It stores nothing.
- An image whose small level would need too much of the file is refused with `too-large`.
- A TIFF of another kind, or with colors that the reader does not know, is refused with `unsupported`. It never shows wrong colors.
- The contract of the reader gets the viewer and its read. This adds to the contract and changes nothing in it.

## Capabilities

### New Capabilities

- `data-reader-images`: the facts and the tiles of an image

### Modified Capabilities

- `data-reader-access`: the log line of a read of an image

## Impact

- Code only in `images/data-reader/`. Two new dependencies in the image: `openreadout` (MIT or Apache-2.0), which decodes the images, and `pillow` (MIT-CMU), which writes the JPEG of a color tile. The tests get `tifffile` and `imagecodecs` (BSD-3-Clause) as a second library.
- No new setting. A read of an image keeps the limit of 1 GiB.
- The first app must accept the shape of `tiles`. Nothing is deployed.
