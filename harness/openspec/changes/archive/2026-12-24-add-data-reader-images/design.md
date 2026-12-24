# Design

## Context

See `proposal.md` for the reason, and the design of `2026-12-23-add-data-reader` for the service, the lock, the grant, the choice of OpenReadout, and the order of the formats. This change starts its step 3 with TIFF. The other formats of images (NDPI, CZI, LIF, ND2, MRXS, iSyntax) and the summary of each other file are later changes that use the same viewer.

### Measured on a laptop, 2026-12-24

Invented images of 8,192 x 8,192 pixels with 3 channels of 16 bits, read through the file object of the reader. A trip is one request that the decoder waits for. No storage was simulated.

| File | Facts | One tile of 512 x 512 in full size |
| --- | --- | --- |
| strips of 1 row, Deflate | 4 trips | 5 trips, 7.8 MiB |
| strips of 64 rows, Deflate | 4 trips | 5 trips, 7.8 MiB |
| one strip for each channel, no compression | 2 trips | 6 trips, 11.8 MiB |
| tiles of 256, no levels | 4 trips | 4 trips, 1.3 MiB |
| tiles of 256 and 4 levels | 7 trips | 4 trips, 1.3 MiB |

- I compared OpenReadout 0.4.0 with known pixels in more than 40 kinds of TIFF. Each type of a number, both orders of bytes, BigTIFF, and each compression without loss is equal. The JPEG pixels differ from `tifffile` by at most 3 of 255.
- **The library gives the stored numbers with no word about their colors.** Inverted gray, colors through a table, CMYK, and CIELAB all come as plain numbers. A viewer would draw them wrong, and no error shows it.
- An OME-TIFF that names another file for a plane gives an error for this plane, and no empty tile. A file with a new name still opens.
- The library takes a failed read for the end of the file. A chain of 700 pages then has 601 with no error. Thus the decoder keeps the failure of each read, and gives no answer after one.
- Pages of a plain TIFF with other colors become another image. In an OME-TIFF they stay in one image.
- 3,000 compressed planes of 89 KB open with 68 trips, because the reader fetches ahead. Pages that are farther apart than 256 KiB cost one trip each.
- The library starts one thread for each processor at the first read of pixels. No setting changes the count. In the lock with 1 GiB, 18 threads used up the address space, and the process ended. With `MALLOC_ARENA_MAX=2` each read below worked.
- A process that forks after this start gives its child no threads, and the child waits without end.
- When memory is short, the library ends the process. The reader then sees a crash, and cannot say `too-large`.
- It gives no pixels of the thumbnail, the label, and the overview of an SVS file.
- The library takes 38 MB on the disk.

### The result, measured through the service on 2026-12-24

The storage was simulated with 20 ms for each request and 625 Mbit/s. Each value is one run on a laptop with other load. No real cloud ran. "First picture" is the last level, and "view" is 4 x 3 tiles in full size.

| File | Facts | First picture | View | Memory |
| --- | --- | --- | --- | --- |
| flat, 8,192 x 8,192 x 3 channels of 16 bits, strips, 237 MiB | 0.1 s | 2.5 s for each channel | 0.6 s | 370 MiB |
| flat, 8,192 x 8,192 colors, strips, 121 MiB | 0.05 s | 3.5 s | 0.8 s | 410 MiB |
| flat, 16,384 x 16,384 of 16 bits, strips, 383 MiB | 0.05 s | 10.6 s | 1.1 s | 460 MiB |
| real: Bio-Formats, 44,853 x 41,590 x 3 channels, 9 levels, 134 MiB | 0.1 s | 0.1 s | 0.2 s | 72 MiB |
| real: Bio-Formats, 51,120 x 54,418 of 32 bits, 9 levels, 50 MiB | 0.1 s | 0.1 s | 0.2 s | 93 MiB |
| real: Aperio SVS with JPEG 2000, 7,952 x 5,735, no levels, 17 MiB | 0.5 s | 1.2 s | 0.6 s | 350 MiB |

- The first picture of a flat image is mostly the wait for the storage, because it needs the whole plane.
- Bio-Formats writes the sizes of a BigTIFF as numbers of 8 bytes, and `tifffile` does not. Only the real files showed this.

## Goals / Non-Goals

**Goals:** a first picture of a flat image, the tiles of a view, the numbers of the file for each channel, and never a wrong color.

**Non-Goals:** a stored copy or an index, volumes (NIfTI, NRRD, and DICOM series stay in the browser), datasets of many files, the correction of a turned image, and the kinds of TIFF of other scanners.

## Decisions

### 1. OpenReadout for TIFF too

The design of the first step chose this library for images, and the numbers above hold it. `tifffile` with `imagecodecs` would be a second way to do the same thing, at 100 MB more. Both stay in the tests as the second library.

- A file with the first bytes of a TIFF goes to this viewer. The name in the grant does not matter.
- The library reports the kind of a TIFF. Only the four kinds of the proposal open, because only these have a test.
- The reader takes the kind of the colors from each page in the file, because the library does not tell it. Only three kinds open: gray where 0 is black, red with green and blue, and the colors of JPEG. An OME-TIFF can put pages with different colors into one image, thus the first page is not enough. The library walks from page to page, and `tiff.py` keeps the tags of each page that goes by. A second walk would fetch the file again.

### 2. The reader makes the small levels from the smallest one of the file

The facts give the levels of the file. When the smallest one is larger than a tile, levels with half of the size follow, until one tile holds the image. A tile of an added level reads the pixels that it covers, and takes their mean.

- The cost is bounded by one plane: the last level reads each pixel of it one time, and a tile of the level before reads a quarter. The plane has at most 480 MiB of pixels, else the file is refused. The decoder reads the pixels in bands, thus it does not hold the plane.
- The viewer takes the brightness of a channel from the first tile of the last level. This tile now holds the whole image.
- Alternative: every second pixel in place of the mean. It is as slow, because the bytes must come anyway, and small bright points go away.
- Alternative: a stored copy with tiles. This is the preprocessing that waits for the metrics. The log line of such a read has the layout `made`, thus the lines give the count of these reads and their time.

### 3. A read has more than one tile

Each read starts a new decoder, which opens the file again. This costs some trips before the first pixel. Thus one read takes up to 100 tiles of one level, plane, and time, and the client joins the tiles that a viewer asks for at the same moment. When the tiles fill at least half of the box around them, they come from one call of the library. Thus a strip that they share is unpacked one time. For 12 tiles of an image in one strip this took 2.6 s, and 6.1 s with one call for each tile.

A tile has 512 x 512 pixels in each image, also when the tiles of the file have another size. The library reads any rectangle, thus one size is enough: files with tiles of 256 give 4 whole ones, and larger tiles are unpacked more than one time in a view. 100 tiles are 26 million pixels, more than a screen has. One channel of 16 bits is then 0.5 MB, and an answer holds 9 of them. When the asked tiles do not fit, the answer has the first ones, as the rows of a table do. Thus a client needs no estimate of the size of a JPEG picture.

### 4. Colors are for the eye, channels are for numbers

An image of 8-bit colors goes out as JPEG with a quality of 90, because a view of a slide takes 8 MB as raw pixels. Each channel goes out as the numbers of the file. An image of colors in another type gives a channel for each color, because one picture of 8 bits would need a guess for its brightness.

Integers of 8 and 16 bits without a sign keep their type. Each other type goes to a 32-bit float, thus a 32-bit integer above 2^24 is the nearest one. The contract says it.

- `pillow` writes the JPEG. The standard library has no encoder. PNG through `zlib` needs no dependency, but a tile is about 5 times as large.

### 5. Each bound comes before the library takes memory

The library ends the process when memory is short, thus the reader compares the sizes first and refuses with `too-large`:

| What | Bound |
| --- | --- |
| the pixels of one plane of the smallest level | 480 MiB, because a read fetches at most 512 MiB |
| the pixels of one compressed strip or tile, because the library unpacks it as a whole | 64 MiB |
| the pixels that one call of the library gives | 64 MiB, thus a large plane comes in bands. A row of squares of a very wide image comes in parts |
| one row of an image, and one tile with all its numbers for each pixel | 64 MiB |
| the blocks of the file that the decoder keeps | 64 MiB, the oldest ones go first |
| the tags of all pages | 32 MiB, because pages can lie over each other |
| the waits for the storage of one read of an image | 600, which is 12 s with 20 ms for each |

A warm decoder has 378 MiB of its 1 GiB in use before the first byte, mostly the code of the libraries. One call can touch two strips, packed and unpacked. With strips of 128 MiB the decoder passed 1 GiB. An image above 64 MiB in one compressed strip is thus refused. Few programs write such a file, and the log line counts the refusals.

The bound of the blocks is for each format, because a read of HDF5 has the same cache.

The service sets `MALLOC_ARENA_MAX=2` for its decoders, beside the setting for OpenBLAS. The warm process opens an image and writes a JPEG picture, but it never reads pixels with the library. Thus the threads start only in the decoder, after the fork.

### 6. `null` is better than a doubtful size

The pixel size is one number for both axes, as the viewer has it. When the two differ, or when the file only has a resolution in inches, it is `null`. A wrong scale bar is worse than none.

## Risks / Trade-offs

- [A TIFF with thousands of compressed planes keeps the place of a page only in the page before. The reader must walk this chain with one trip for each page] → The bound of 600 waits. Such a file gives `too-large`, and not `storage_failed`, which would ask for a new try without end.
- [A view of a flat image makes the storage send the same strips to more than one read] → One read takes the tiles of a view.
- [A compressed image in one strip must be unpacked as a whole for each band] → The bound of a strip.
- [A machine with very many processors gives the library more threads, each with 2 MiB of address space] → 100 processors take 200 MiB. The README says it.
- [A slide shows no label] → The contract has the kinds `label` and `overview` for the formats that give them. A label can also hold the name of a patient.
- [The library is young, and one person wrote nearly all of it] → As in the first step: a fixed version, the second library in the tests, and one module.
- [A turned image shows as it is stored] → The same as in `tifffile`. The contract says it.
