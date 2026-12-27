# Design

## Context

See `proposal.md` for the reason. The viewer `tiles`, the added levels, and the bounds come from `2026-12-24-add-data-reader-images` and `2026-12-27-add-data-reader-microscopes`.

A slide is `name.mrxs`, a small JPEG preview, and the folder `name/` with `Slidedat.ini` (settings), `Index.dat` (the place of each stored picture), and `Data0000.dat` and more (the pictures). The scanner divides each photo of its camera into a square of pictures. One table has the place of each photo. A picture of a small level holds many photos, and each of them has its own place there.

OpenReadout 0.4.0 reads the format, but from Python it opens either a path or one file object. The locked decoder has no paths, and a slide is not one file.

## Goals / Non-Goals

**Goals:** the same tiles as for another slide, at the places that OpenSlide gives, and no background color in the place of lost data.

**Non-Goals:** the label and the preview picture, slides with more than three filters, and pictures in JPEG XR.

## Decisions

### 1. Our own parser in one module

The format has a public description by OpenSlide and by OpenReadout, both without code of the vendor. The parser needs two tables and about 300 lines. It is Python in the locked process, thus a wrong number gives an exception and not a wrong access to memory. Pillow decodes the pictures, and it is in the image already.

- The module gives the few calls of OpenReadout that the viewer uses. Thus the levels, the tiles, and the answers are the same code for each image.
- Alternative: OpenSlide (LGPL-2.1). It is a new C library with its own dependencies, and it also opens only paths.
- Alternative: a change in OpenReadout, so that Python can give it many files. It is right in the long term, but this project does not own that library. A stored picture would also cost one wait each, because the library reads them one after the other.

### 2. The files of a slide look like one file

The decoder asks for ranges in one row of bytes: the files of the grant, one after the other. The service finds the file of each range. Thus the pictures of a view come in one request of many ranges, also from many files, and the bounds of a read count all files together. The service gives a decoder only the first file, except for a slide.

The name decides, as for a file of R: the preview is a plain JPEG, and nothing in it tells that there is a slide.

### 3. The nearest stored pixel in a small level

A photo of a small level lies between two pixels. OpenSlide mixes the two. The reader takes the nearest one, at most half a pixel away. Each value is then a stored one, and a piece covers each pixel that it touches, thus no line shows between two pieces. The full image has no such places, and its pixels are the stored ones.

### 4. A lost picture is an error

A smaller level must have the picture for each stored picture of the full image. The check comes with the read of the level, thus the other levels still open. Without this check, a broken index would show the background color, which looks like empty glass. A photo that the scanner marks as not taken has the background color.

The head of a data file does not help against two files that changed places. In a real slide it has the name of the slide in another form, cut at 32 bytes. OpenReadout gives only a warning for it.

### Measured on 2026-12-27, against OpenReadout with the slide on a disk

The slide is `CMU-1-Saved-1_16` of the OpenSlide test data (CC0). The sizes of the six levels are equal. In the full image, 99.9 % of the pixels differ by 2 of 255 or less, which is the difference between two JPEG decoders. In the small levels the mean difference is 0.4 to 5, from the nearest pixel. A picture of a level shows no line and no gap.

The library also reads the invented slides of the tests from a disk, and each pixel of the full image is the known one: with the plain table, with the packed one, with no table, and with PNG and BMP pictures.

### The result, measured through the service on 2026-12-27

The storage was simulated with 20 ms for each request and 625 Mbit/s. Each value is one run on a laptop. No real cloud ran. "View" is up to 4 x 3 tiles, and the value is the slowest level.

| Slide | Facts | Smallest level | View | Memory |
| --- | --- | --- | --- | --- |
| `CMU-1-Saved-1_16`, 7,436 x 15,494, 2,228 photos | 0.1 s | 0.1 s | 0.2 s | 63 MiB |
| Invented, 81,760 x 226,528, 205,568 pictures in the full image | 0.2 s | 0.3 s | 0.4 s | 73 MiB |

A read takes the index each time, 4.4 MB for the invented slide. The pictures of a view come in one round of requests.

### Licenses

OpenReadout 0.4.0 is MIT or Apache-2.0, and its notes about the format have the same license. Pillow is MIT-CMU. Both are in the image already. No code of OpenSlide (LGPL-2.1) is used, only the facts of its public page about the format.

## Risks / Trade-offs

- [Only a few public slides prove the format] → The tests write small slides with known pixels for each form of the tables, and the library reads the same small slides.
- [A new scanner writes another form] → The reader refuses each code of a picture and each layout that it does not know.
- [Pillow now decodes hostile pictures] → This occurs in the locked process with 1 GiB, and only for JPEG, PNG, and BMP. The size of a picture must be the one of its level before Pillow takes the memory.
