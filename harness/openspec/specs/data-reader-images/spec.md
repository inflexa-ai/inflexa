# data-reader-images Specification

## Purpose

The data reader gives a viewer the tiles of an image that a browser cannot open in parts. It makes the small levels that the file does not have, and refuses a file whose picture it could show wrong.

## Requirements

### Requirement: The facts of an image file

For an OME-TIFF, a plain TIFF or BigTIFF, a TIFF of ImageJ, or an Aperio SVS file, the reader SHALL name the viewer `tiles`. It SHALL give for each image a name that no other image of the file has, its kind (`image`, `label`, or `overview`), the size of each level with the full image first, the size of a tile, and the counts of the planes and the times. It SHALL give the size of a pixel in micrometers or `null`, and the pixels as `color` or as named channels of one type.

#### Scenario: An OME-TIFF with channels
- **WHEN** a client asks for the facts of an OME-TIFF with three named channels, 5 planes, 4 times, and a pixel size
- **THEN** the answer has the three names in the order of the file, 5 planes, 4 times, and the pixel size in micrometers

#### Scenario: Two images with one name
- **WHEN** a file has two images that both have the name `A`
- **THEN** each image has its own name in the facts, and a read with this name gives the pixels of this image

#### Scenario: A slide with a label
- **WHEN** an SVS file has a slide, a thumbnail, a label, and an overview
- **THEN** the facts give the slide with the levels of the file, and no image is the label with the kind `image`

#### Scenario: A pixel size that the file does not tell
- **WHEN** a file has no pixel size, or only the resolution of a print, or a size for the width that differs from the one for the height by more than 1 %
- **THEN** the pixel size is `null`

### Requirement: Small levels of an image that has none

The levels SHALL be the ones of the file. When the smallest level of the file is larger than one tile, the reader SHALL add levels, each with half of the width and the height of the one before, rounded up, until one tile holds the last level. A pixel of an added level SHALL be the mean of the pixels that it covers in the smallest level of the file. The reader SHALL store nothing.

#### Scenario: A flat image
- **WHEN** an image has 8,192 x 8,000 pixels in strips, and no smaller level
- **THEN** the facts give levels down to 512 x 500, and the tile of the last level shows the whole image

#### Scenario: A file with its own levels
- **WHEN** an OME-TIFF has levels in the file, and the last one fits into one tile
- **THEN** the facts give exactly these levels, and a tile has the pixels of the file

#### Scenario: A small level that needs too much
- **WHEN** the smallest level of an image has more than 480 MiB of pixels in one plane, or keeps them compressed in strips that each unpack to more than the bound of a strip
- **THEN** the answer to the facts is 422 `too-large`, and the reader fetches no pixels

### Requirement: The tiles of a level

A read SHALL name one image, one level, one plane, one time, its channels, and 1 to 100 places of tiles. The answer SHALL have the tiles in the order of the places, each with its width and its height. A tile at the right or the bottom edge SHALL have its real size. An answer SHALL be at most 5 MB. When the asked tiles are larger, the answer SHALL have fewer of them, and the client asks again for the rest.

#### Scenario: A tile at the edge
- **WHEN** a client asks for the last tile of an image of 700 x 600 pixels
- **THEN** the tile has 188 x 88 pixels

#### Scenario: More tiles than an answer holds
- **WHEN** a client asks for 100 tiles that need more than 5 MB
- **THEN** the answer has the first ones that fit, and is smaller than 5 MB

#### Scenario: One tile that is too large
- **WHEN** the first asked tile alone, with all its channels, is larger than 5 MB
- **THEN** the answer is 422 `too-large`, and not an answer with no tile

#### Scenario: A place that the image does not have
- **WHEN** a read names an image, a level, a plane, a time, a channel, or a place that the facts do not have
- **THEN** the answer is 404 `not_found`

### Requirement: The channels of a read

A read of an image with channels SHALL name 1 to 100 of them by their place in the facts, each one time. A read of an image of colors SHALL have an empty list of channels.

#### Scenario: Two channels of a tile
- **WHEN** a client asks for a tile with the channels 2 and 0
- **THEN** the answer has the values of channel 2 and then of channel 0, equal to the ones of the file

#### Scenario: Channels that do not fit the image
- **WHEN** a read names a channel of an image of colors, or no channel of another image
- **THEN** the answer is 404 `not_found`

### Requirement: The values of a pixel

The value of a channel SHALL be the one of the file, as 8 or 16 bits without a sign, or as a 32-bit float for each other type. An image with 8-bit red, green, and blue in each pixel SHALL be `color`, its tile SHALL be a JPEG picture, and its transparency SHALL be left out. An image with these colors in another type SHALL give channels with the names `Red`, `Green`, `Blue`, and `Alpha`.

#### Scenario: A known color
- **WHEN** a client reads a tile of an image with a red, a green, and a blue field
- **THEN** each field has its color, also when the file has another compression or another order of its bytes

#### Scenario: Colors with 16 bits
- **WHEN** an image has 16-bit red, green, and blue in each pixel
- **THEN** the facts have the channels `Red`, `Green`, and `Blue`, and a tile has the numbers of the file

#### Scenario: Each type of a number
- **WHEN** a file has integers of 8, 16, or 32 bits, with or without a sign, or floats of 16, 32, or 64 bits
- **THEN** each value of a tile is the one of the file, or the nearest 32-bit float

### Requirement: An image with many pages

A file that keeps the place of a page only in the page before SHALL open while the reader can find its pages with at most 600 waits for the storage. Above this bound the answer SHALL be `too-large`, because a new try gives the same answer.

#### Scenario: Thousands of small pages
- **WHEN** a TIFF has 3,000 pages at a distance of 90 kB from each other
- **THEN** the facts and a tile of the last plane open

#### Scenario: Too many large pages
- **WHEN** the pages of a file need more than 600 waits
- **THEN** the answer is 422 `too-large`, and not 502 `storage_failed`

### Requirement: No wrong picture

The reader SHALL refuse with `unsupported` each TIFF whose picture it could show wrong: a kind of TIFF that this capability does not name, colors through a table, inverted gray, CMYK, or CIELAB colors, and a compression that it cannot decode. It SHALL refuse a read of a plane that is in another file. A broken file SHALL give `unsupported` or `too-large`, and SHALL stop no read of another file.

#### Scenario: Colors that the reader does not know
- **WHEN** a TIFF has colors through a table, inverted gray, or CMYK colors
- **THEN** the answer is 422 `unsupported`

#### Scenario: One plane with other colors
- **WHEN** an OME-TIFF has two planes in one image, and 0 is white in the second one
- **THEN** the answer to the facts is 422 `unsupported`

#### Scenario: Two readings of one page
- **WHEN** a page has a tag for its size, its colors, or its compression two times, or in a form that the reader does not know
- **THEN** the answer is 422 `unsupported`

#### Scenario: Planes in another file
- **WHEN** an OME-TIFF names another file for some of its planes
- **THEN** the planes of this file open, and a read of another plane is 422 `unsupported` and never an empty tile

#### Scenario: A file that is cut
- **WHEN** a file ends before the pixels of a tile
- **THEN** the read of this tile is refused, and a tile whose pixels are there still opens
