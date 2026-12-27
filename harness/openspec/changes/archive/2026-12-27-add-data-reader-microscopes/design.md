# Design

## Context

See `proposal.md` for the reason, and the design of `2026-12-24-add-data-reader-images` for the viewer `tiles`, the added levels, and the bounds of a TIFF. OpenReadout 0.4.0 is in the image, and it reads the four formats.

### Measured on a laptop, 2026-12-27

Each row is a clean process with 1 GiB of address space. The files are invented, and the pixels are noise of 12 bits. "Read" is what the library takes from the file.

| File | Open | One tile of 512 x 512 | Memory above the start |
| --- | --- | --- | --- |
| CZI, 100,000 blocks | 0.04 s | 0.02 s | 49 MiB |
| CZI, one block of 8,192 x 8,192 with 16 bits | 0 s | 0.04 s, 128 MiB read | 261 MiB |
| LIF, 2,000 images | 0.04 s | 0 s | 24 MiB |
| LIF, a plane of 8,192 x 8,192 with 16 bits | 0 s | 0.06 s, 128 MiB read | 260 MiB |
| ND2, 50,000 frames | 0 s | 0 s | 8 MiB |
| ND2, the same plane, not compressed | 0 s | 0.03 s, 128 MiB read | 260 MiB |
| ND2, the same plane, compressed | 0 s | 0.44 s, 111 MiB read | 243 MiB |

- The pixels of the invented files are equal to the known ones. Colors that a file stores blue first come back as red, green, and blue.
- **The library reads the head of each block when it opens a CZI.** 100 blocks took 101 reads. The heads serve only the list of the parts and the check of the file.
- The library refuses a block in another file, a compression that it does not know, blocks with different types of pixels in one scene, a plane with no block, and a frame that was never written. It gives 0 only for a channel that a phase of the light does not have, and it names this channel. For a block that is missing inside of a plane it gives 0 too, because the microscope did not scan that place.
- A LIF and an ND2 come as a whole plane for each call, and an ND2 with all channels of the frame.
- An NDPI level is one JPEG picture for the whole level. The library reads a part of it through the places of the restart marks (tag 65426): 103 ms and 1.5 MB for a tile of a slide of 26,880 x 16,896.

### The result, measured through the service on 2026-12-27

The storage was simulated with 20 ms for each request and 625 Mbit/s. Each value is one run on a laptop. No real cloud ran. "First picture" is the last level, and "view" is up to 4 x 3 tiles in full size. The files are public, with the license CC BY 4.0, from Zenodo.

| File | Facts | First picture | View | Memory |
| --- | --- | --- | --- | --- |
| CZI, 1,388 x 1,040 x 3 channels, record 10989097 | 0.1 s | 0.2 s | 0.2 s | 68 MiB |
| CZI, 2 scenes of 486 x 486, 4 planes, 3 times, record 7015307 | 0.2 s | 0.2 s | 0.3 s | 67 MiB |
| ND2, 2,880 x 2,048 colors, record 12734440 | 0.1 s | 0.6 s | 0.6 s | 128 MiB |
| LIF, 3 images of 1,024 x 1,024 x 4 channels, record 7509202 | 0.1 s | 0.3 s | 0.3 s | 67 MiB |
| NDPI, 26,880 x 16,896, 6 levels, record 12697479 | 0.2 s | 0.2 s | 0.4 s | 98 MiB |

- Each value of a channel is equal to the one of `czifile`, `nd2`, and `liffile`. The colors differ by the loss of the JPEG tile, by 0.7 to 1.4 of 255 in the mean.
- `nd2` gives the colors blue first, as the file stores them. The picture of the reader has the colors of the stain.
- A CZI with 360,000 blocks, near the bound of its directory, takes 0.3 s for the facts and 2.7 s for a tile, with 256 MiB.

## Goals / Non-Goals

**Goals:** the same tiles and facts as for a TIFF, a bound before each large read, and no pixel that is not in the file.

**Non-Goals:** the label and the preview picture of a slide, one color picture from the three color channels of a LIF, a tile scan of a LIF above the bound of a plane, the old ND2 files with JPEG 2000, and the other formats of Leica (LOF, XLEF).

## Decisions

### 1. One class for all images

`tiles.py` keeps one class. The first bytes select the container, and the container gives the file object for the library, the bound, and the checks that only it needs. The levels, the tiles, the colors, and the answer are the same code for each format.

- Alternative: a class for each vendor. The formats differ only in a few lines, and each class would hold a copy of the levels.

### 2. The reader ends the walk over the blocks of a CZI

The library goes from segment to segment through the size that each one names. The reader gives it the first segment with a size that spans the file. The walk then ends after one step, and the open takes the header, the directory, the text, and the few attachments. On four files the facts and the pixels were equal with and without this, and 101 reads became 2. In the reader, which fetches ahead, the walk over 210 MB took 85 requests and the whole file. A file above 512 MiB would not open at all.

- The library also uses this walk to repair a directory that is broken. Without the walk it keeps the entries before the broken one, and the other blocks would show as 0. Thus the reader goes through the entries of the directory one time, and refuses a file whose directory breaks. It looks only at the mark and the size of each entry. The directory has at most 32 MiB.
- An ND2 has the same problem with its map: when the map is broken, the library goes through the whole file. Thus the reader takes the map first, and from it the attributes of the frames: the count of the components, the stored size of a row, and the compression. The library gives the same numbers only with all its other text.
- Alternative: our own parser for the whole directory. It would be a second reader of the format, and the library already refuses what it cannot read.
- Alternative: fetch all heads at the same time. 100,000 blocks need up to 100,000 requests to the storage.
- `entries()` of the library is not used for these formats. It takes 370 MiB for 100,000 blocks.

### 3. A whole plane is read one time for a read

For a LIF and an ND2 the reader takes the box around all asked tiles in one call for each channel, also when the tiles are far apart, and an added level comes from one band. It cuts the tiles from the pixels of one channel before it reads the next one. Thus one plane is in memory, and not one for each channel. This order replaces the one for TIFF too, because the numbers of an answer have at most 5 MB.

The bound of 128 MiB is for the plane as the file stores it. A packed ND2 frame, its unpacked bytes, and its channels are in memory at the same time, thus a larger bound does not fit into 1 GiB with the 378 MiB of a warm decoder.

### 4. The refusal belongs to the image

A LIF is a project with many images. One large tile scan must not hide the rest. The contract needs no change: the facts have the image, and its read has the refusal. The app shows this refusal for the image. When no image opens, the facts give the refusal, thus the app shows one card and not an empty stage. A TIFF keeps its rule, because its images are the levels and planes of one picture.

### 5. NDPI is a TIFF with one more tag

The kind `hamamatsu-ndpi` opens. The bound of a strip does not apply to a JPEG page that has the places of its restart marks, because the library unpacks only the marked parts that a tile needs. The places in a file above 4 GiB need 64 bits, which the library does not read, thus such a file is refused.

### 6. A wrong picture that the library does not name

The review found three cases where the library gives pixels with no error, and they are not right. The reader refuses each one:

- four samples in one channel of an ND2, because the library turns only three of them into red, green, and blue
- channels of a LIF with different types, because the library reads each one in the type of the first. It tells the count of bits only when all channels agree, thus more than one channel of floats is refused too
- an ND2 with a color channel beside a gray one, because each channel of the viewer has the same count of samples

## Risks / Trade-offs

- [A block of a CZI in JPEG or JPEG XR is smaller than its entry says] → The rest of the block is 0. Zeiss gives this rule for each program that reads a CZI (libCZI, "Resolution Protocol", case 2), and the library does not tell about it. The contract says it.

- [A block of a CZI is larger than the memory] → The library ends the process, and the answer is `unsupported` with the reason `crash` in the log. The reader does not know the size of a block before the call. A block is one picture of a camera, thus this is rare, and no answer is wrong.
- [The walk of the library changes in a new version] → The version is fixed, and a test counts the requests for a file with many blocks.
- [A color LIF shows as three channels] → The channels have the names `Red`, `Green`, and `Blue`, and their numbers are right.
- [Only a few real files prove each format] → `czifile`, `liffile`, `nd2`, and `tifffile` read the same real files one time, in the proof of the pull request. They are not a dependency of the tests: `nd2` alone brings `dask` and `pydantic`. The real files are not in git, because of their size.
