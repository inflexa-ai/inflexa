# data-reader-images Specification

## Purpose

The data reader gives a viewer the tiles of an image that a browser cannot open in parts. It makes the small levels that the file does not have, and refuses a file whose picture it could show wrong.

## Requirements

### Requirement: The facts of an image file

For an OME-TIFF, a plain TIFF or BigTIFF, a TIFF of ImageJ, an Aperio SVS file, a Hamamatsu NDPI file, or a file of a microscope that this capability names, the reader SHALL name the viewer `tiles`. It SHALL give for each image a name that no other image of the file has, its kind `image`, the size of each level with the full image first, the size of a tile, and the counts of the planes and the times. It SHALL give the size of a pixel in micrometers or `null`, and the pixels as `color` or as named channels of one type.

#### Scenario: An OME-TIFF with channels
- **WHEN** a client asks for the facts of an OME-TIFF with three named channels, 5 planes, 4 times, and a pixel size
- **THEN** the answer has the three names in the order of the file, 5 planes, 4 times, and the pixel size in micrometers

#### Scenario: Two images with one name
- **WHEN** a file has two images that both have the name `A`
- **THEN** each image has its own name in the facts, and a read with this name gives the pixels of this image

#### Scenario: A pixel size that the file does not tell
- **WHEN** a file has no pixel size, or only the resolution of a print, or a size for the width that differs from the one for the height by more than 1 %
- **THEN** the pixel size is `null`

### Requirement: No label of a slide

The label of a slide can have the name of a patient. No answer of the reader SHALL have the photo of the label, or the photo of the whole slide with its label. The reader SHALL leave out an image that a name such as `label image`, `macro image`, `thumbnail`, or `overview` marks, an image that a TIFF marks as a photo of the slide, and the image that covers the whole slide in a Leica SCN file. When it is not sure, the reader SHALL leave the image out: an image of colors with no pixel size, or with a pixel above 5 µm, beside a scan or a larger image. One rule SHALL give the levels of each image, in a file of each format, and each read of a pixel SHALL take its level from it. A smaller level SHALL count only when it has the proportions of the full image. In a TIFF, it SHALL also have no mark of a photo, and tiles when the full image has tiles. An image of its own SHALL NOT count as a level of another one.

#### Scenario: A slide with a label
- **WHEN** an SVS, NDPI, or QPTIFF file has a slide, a label, and an overview
- **THEN** the facts give only the slide with the levels of the file

#### Scenario: A slide in an OME-TIFF
- **WHEN** an OME-TIFF has the images `scan`, `label image`, and `macro image`
- **THEN** the facts give only `scan`, and a read of `label image` gives 404 `not_found`

#### Scenario: A label with no name
- **WHEN** a file has a scan with a pixel of 0.5 µm, and an image of colors with no pixel size
- **THEN** the facts give only the scan

#### Scenario: A photo of the slide as a page of a plain TIFF
- **WHEN** a plain TIFF has a slide, a level of it, and a smaller page with other proportions
- **THEN** the page is no level, and the smallest level shows the slide

#### Scenario: A label that the file calls a level
- **WHEN** an OME-TIFF names a page as a level, and the page has other proportions, the mark of a photo, or strips beside a slide in tiles
- **THEN** the page is no level, and no tile shows it

#### Scenario: A smaller image with the proportions of the slide
- **WHEN** an OME-TIFF has two images of colors with the same proportions and no pixel size
- **THEN** the facts give only the larger one

#### Scenario: A photo on another plane
- **WHEN** an image has two planes, and the page of the second plane in a level has the mark of a photo
- **THEN** the image does not have that level

#### Scenario: A photo on the level of another channel
- **WHEN** each channel of an OME-TIFF names its own page for a level, and the page of the second channel has the mark of a photo
- **THEN** a tile of that level for the second channel gives 422 `unsupported`

#### Scenario: A label alone
- **WHEN** a file has only the photo of a label
- **THEN** the answer is 422 `unsupported`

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

### Requirement: The images of a microscope file

The reader SHALL open Zeiss CZI, Nikon ND2, and Leica LIF files with the viewer `tiles`. Each scene of a CZI, each position of an ND2, and each image of a LIF SHALL be one image of the file, with the name that the file gives it. The reader SHALL find the format from the content of the file.

#### Scenario: A CZI with two scenes
- **WHEN** a CZI has the scenes `B2` and `B3`, each with 4 planes, 3 times, and a smaller stored level
- **THEN** the facts have the images `B2` and `B3` with 4 planes, 3 times, and the levels of the file, and a tile has the pixels of its scene

#### Scenario: A mosaic
- **WHEN** a scene of a CZI has many stored blocks beside each other
- **THEN** a tile that lies over the edge of two blocks has the pixels of both, and a place where the microscope stored no block is 0

#### Scenario: An ND2 with positions
- **WHEN** an ND2 has 4 positions with 5 planes, 3 times, and 2 channels
- **THEN** the facts have 4 images, and a tile has the values of its position, plane, time, and channel

#### Scenario: A LIF with series
- **WHEN** a LIF has three images with 4 named channels
- **THEN** the facts have three images with these names of the channels, and each value of a tile is the one of the file

#### Scenario: Colors that the file stores blue first
- **WHEN** a CZI or an ND2 has a red, a green, and a blue field in 8 bits
- **THEN** the image is `color`, and each field has its color

### Requirement: A Hamamatsu slide

The reader SHALL open an NDPI file with the levels of the file. It SHALL give the tiles of a level that is one JPEG picture with restart marks, however large this picture is, when the file also has a small level. An NDPI file above 4 GiB SHALL give 422 `unsupported`.

#### Scenario: A large level in one picture
- **WHEN** the full image of an NDPI is one JPEG picture that unpacks to more than 1 GiB, and the file has the places of its restart marks
- **THEN** a tile of the full image opens within the memory of a decoder

#### Scenario: A large level with no restart marks
- **WHEN** the file does not have the places of the restart marks of such a picture
- **THEN** the answer to the facts is 422 `too-large`

### Requirement: One image that does not open

The facts of a CZI, an ND2, or a LIF SHALL list each image, also one that the reader knows it cannot open. A read of such an image SHALL be refused with the reason of this image. When no image of the file can open, the answer to the facts SHALL be this refusal.

#### Scenario: A large image beside a small one
- **WHEN** a LIF has an image with a plane above the bound and a small image
- **THEN** the facts have both images, a tile of the small one opens, and a tile of the large one is 422 `too-large`

#### Scenario: Only a large image
- **WHEN** the only image of an ND2 has a plane above the bound
- **THEN** the answer to the facts is 422 `too-large`

### Requirement: The bound of a whole plane

An ND2 and a LIF have no tiles, thus a read takes a whole plane. A plane of a LIF, and a frame of an ND2 with all its channels, SHALL have at most 128 MiB. A read of an image above this bound SHALL be 422 `too-large`, before the reader fetches its pixels.

#### Scenario: A plane at the bound
- **WHEN** a plane of 8,192 x 8,192 pixels with 16 bits is in an ND2 or a LIF, compressed or not
- **THEN** a tile of the full image and the tile of the last level open within the memory of a decoder

#### Scenario: A plane above the bound
- **WHEN** a frame of an ND2 has 3 channels of 8,192 x 8,192 pixels with 16 bits
- **THEN** a read is 422 `too-large`, and the storage gives none of its pixels

### Requirement: The open of a file with many blocks

The reader SHALL open a CZI without a read of its stored blocks. Thus the count of the requests to the storage SHALL NOT grow with the count of the blocks.

#### Scenario: A mosaic with 700 blocks
- **WHEN** a client asks for the facts of a CZI with 700 blocks and 210 MB
- **THEN** the reader needs at most 10 requests and 5 MB from the storage

### Requirement: No made pixels in a microscope file

The reader SHALL refuse a read with `unsupported`, and SHALL NOT answer with 0, when the pixels are not in the file or the reader cannot decode them.

#### Scenario: Blocks in another file
- **WHEN** a CZI names another file for the block of a tile
- **THEN** the read is 422 `unsupported`

#### Scenario: A list of blocks that breaks
- **WHEN** the list of the blocks of a CZI has a broken entry after good ones, or names fewer blocks than it holds
- **THEN** the answer to the facts is 422 `unsupported`, and no place of a missing block is 0

#### Scenario: A channel that one image does not have
- **WHEN** a scene of a CZI has a channel in one phase of the light and not in the other
- **THEN** a read of the image that does not have it is 422 `unsupported`

#### Scenario: A frame that the microscope never wrote
- **WHEN** an ND2 names 3 times and has the frames of 2
- **THEN** the tiles of the first two times open, and a read of the third is 422 `unsupported`

#### Scenario: Raw data of photon times
- **WHEN** an image of a LIF holds the raw times of single photons
- **THEN** a read of it is 422 `unsupported`, and the other images of the file open

#### Scenario: A lossy ND2
- **WHEN** an ND2 has frames with lossy compression
- **THEN** the answer to the facts is 422 `unsupported`

#### Scenario: Channels of different types
- **WHEN** an image of a LIF has a channel with 8 bits and one with 16 bits, or an ND2 has a color channel beside a gray one
- **THEN** the image is refused with `unsupported`, and no channel has the numbers of another type

#### Scenario: Four samples for each pixel
- **WHEN** an ND2 has four samples in one channel, and nothing tells their order
- **THEN** the image is refused with `unsupported`, and no picture has red in the place of blue

### Requirement: A slide in a folder

The reader SHALL open a 3DHISTECH MIRAX slide when the grant has its `.mrxs` file first, and the files of the folder with the same name after it. The slide SHALL be one image with the levels of the file and the size of a pixel. A slide with colors SHALL be `color`. A fluorescence slide SHALL have one channel of 8 bits for each filter, with the name of the filter.

#### Scenario: A slide with colors
- **WHEN** a client reads a slide whose photos have known colors
- **THEN** the facts have one image of the kind `color` with the levels of the file, and a tile of the full image has the stored pixels

#### Scenario: A slide with three filters
- **WHEN** a fluorescence slide has the filters `DAPI`, `FITC`, and `TRITC`
- **THEN** the facts have these three channels, and each one has the numbers of its own filter

#### Scenario: Names in other letters
- **WHEN** the names of the files in the grant differ from the names in the settings of the slide only in small and large letters
- **THEN** the slide opens

### Requirement: The photos of a slide

A scanner takes photos that overlap. The reader SHALL put each photo at the place that the file gives it. The file has each photo as a grid of small pictures. Where two pictures overlap, the one that comes later in the grid of the slide SHALL show. A place that no photo covers SHALL have the background color of the file. In a smaller level, a pixel SHALL have the value of the nearest stored pixel. A slide with no table of places SHALL have its pictures side by side.

#### Scenario: Two photos that overlap
- **WHEN** two photos overlap by some pixels
- **THEN** a tile over the overlap has the pixels of the later pictures there, and no line between the photos

#### Scenario: A photo that the scanner left out
- **WHEN** the scanner marks a photo as not taken
- **THEN** its place has the background color, and the other photos are at their places

#### Scenario: Empty glass
- **WHEN** a client reads a tile where no photo is
- **THEN** the tile has the background color of the file

#### Scenario: A packed table of places
- **WHEN** a slide has its table of places packed, as newer scanners write it
- **THEN** each photo is at its place

#### Scenario: A smaller level
- **WHEN** one stored picture of a smaller level holds many photos
- **THEN** each photo is at its own place in this level, and no place inside the scanned area has the background color

### Requirement: A slide that is not complete

The reader SHALL refuse a slide with `unsupported` when a file of its folder that the read needs is not in the grant, when its index does not agree with its settings, when a smaller level has no picture for a photo of the full image, when two files of the grant have the same name apart from small and large letters, or when it stores more than one filter in one color. It SHALL NOT show the background color in the place of a stored picture that it cannot read.

#### Scenario: Only the first file
- **WHEN** the grant has the `.mrxs` file and no file of the folder
- **THEN** the answer to the facts is 422 `unsupported`

#### Scenario: One missing data file
- **WHEN** the grant has no data file for the pictures of a tile
- **THEN** the read of this tile is 422 `unsupported`, and a tile whose pictures are there opens

#### Scenario: Two files with one name
- **WHEN** the grant has `slide/Index.dat` and `slide/INDEX.DAT`
- **THEN** the answer to the facts is 422 `unsupported`

#### Scenario: A photo that a smaller level leaves out
- **WHEN** the index of a smaller level has no picture for a photo of the full image
- **THEN** the read of this level is 422 `unsupported`, and the full image opens

#### Scenario: A table of places that is empty
- **WHEN** the settings name a table of places, and the index has no item for it
- **THEN** the answer to the facts is 422 `unsupported`, and the pictures do not lie side by side

#### Scenario: A broken index
- **WHEN** the index has a chain of pages that comes back to its start, a picture outside of its file, a cell outside of the grid, or the name of another slide
- **THEN** the answer is 422 `unsupported` or `too-large`, and a read of another file is not disturbed

### Requirement: The storage of a slide

The reader SHALL ask the storage at the same time for all stored pictures of tiles that lie side by side. It SHALL NOT ask for a file of the slide that the read does not need.

#### Scenario: A view of a slide
- **WHEN** one read of tiles needs at least 50 requests to a storage that takes 100 ms for each
- **THEN** the answer comes in less than a third of the time that the requests take one after the other

#### Scenario: A small file between two others
- **WHEN** the stored pictures of a tile are in two files, and a third file is between them in the grant
- **THEN** the storage gives no byte of the third file

### Requirement: The other kinds of slides, microscopes, and gels

The reader SHALL open Zeiss LSM, PerkinElmer QPTIFF, Leica SCN, and Bio-Rad SCN files with the viewer `tiles`. It SHALL find the format from the content, because two of them share the ending `.scn`. The bounds and the refusals of each other image SHALL hold for them.

#### Scenario: An LSM with channels
- **WHEN** an LSM file has two channels, 3 planes, and a small preview beside each plane
- **THEN** the facts have one image with the names of the channels and 3 planes, the preview is not an image of it, and a tile has the pixels of the file

#### Scenario: A QPTIFF with filters
- **WHEN** a QPTIFF file has one page for each of two filters, and smaller levels
- **THEN** the facts have one image with the names of the filters and the levels of the file

#### Scenario: A Leica slide
- **WHEN** a Leica SCN file has a slide with levels
- **THEN** a tile of each level has the pixels of the file

#### Scenario: A gel
- **WHEN** a Bio-Rad SCN file has a gel in 16 bits
- **THEN** the image has one channel, and a tile has the values of the file

### Requirement: The numbers of an image

The read `measure` SHALL give the count, the sum, the smallest, and the largest number of each asked channel in a shape, or in the image without the shape. A pixel SHALL belong to the shape by its middle. A pixel that is no number SHALL NOT count. The places SHALL be in pixels of the full image.

#### Scenario: A free shape and the rest
- **WHEN** a client asks with a free shape, and again with `exclude`, and both answers come from one level
- **THEN** the two answers have each pixel of the image one time

#### Scenario: A small shape and the rest of a large image
- **WHEN** the rest of the image needs a coarser level than the shape
- **THEN** each answer names the size of its own pixels, and the shape keeps the finer ones

#### Scenario: An image that the counted squares do not divide
- **WHEN** a client asks for the whole of an image with 201 x 201 pixels, and the reader counts squares of 4 x 4 pixels
- **THEN** the answer has 51 x 51 squares, also the smaller ones at the edges

#### Scenario: A large image
- **WHEN** the shape needs more than 64 parts at the finest level
- **THEN** the numbers come from a coarser level, and the answer names the size of its pixels

### Requirement: The separate objects of a channel

With `objects`, the read SHALL find the separate objects of one channel whose width is in the asked range, and it SHALL give the middle, the area, and the mean of each asked channel in the object and in a ring around it. The answer SHALL name its method with a version. It SHALL count the objects that are narrower and wider than the range apart.

#### Scenario: Each object with its middle and its area
- **WHEN** a channel has 48 round objects with a radius of 10 pixels on a ground with noise
- **THEN** the answer has 48 objects at their places, each with an area within 20 % of its own

#### Scenario: A stain on the skin
- **WHEN** a channel is bright only in a ring around some objects
- **THEN** the mean around these objects is high, and the mean in them is low

#### Scenario: Dark objects
- **WHEN** the objects are darker than the ground, and the client asks for dark ones
- **THEN** the answer has them

#### Scenario: Another width
- **WHEN** each object is narrower than the asked range
- **THEN** the list is empty, and `smaller` has their count

#### Scenario: A crowd
- **WHEN** the objects touch on each side, and the light between them stays far above the ground
- **THEN** the count is within 5 % of theirs

### Requirement: No object from noise

A place without an object SHALL give none, also when its noise is high, its light is not even, or a bright field ends in it.

#### Scenario: A ground with no object
- **WHEN** the shape has only noise and a slow change of the light
- **THEN** the answer has no object, at each asked width

### Requirement: The parts of the numbers of an image

A read SHALL answer for one part of the shape, and the answer SHALL name the count of the parts. The counts and the sums of all parts SHALL add up. An object SHALL be in one part only.

#### Scenario: An object at a border
- **WHEN** the middle of an object is on the border of four parts
- **THEN** one part has it

### Requirement: An image with no numbers

An image with red, green, and blue in each pixel, and objects with a typical width below 6 pixels of the full image, SHALL give `unsupported`. A shape outside of the image and a part after the last one SHALL give `bad_request`.

#### Scenario: Stained tissue
- **WHEN** a client asks for the numbers of an image with red, green, and blue in 8 or 16 bits
- **THEN** the answer is `unsupported`

### Requirement: One picture of an image

The read `picture` SHALL draw a part of an image, or the whole image, as one PNG of at most 1,024 × 768 pixels, and the request SHALL name no size. The channels SHALL add up on black in the asked colors, and a channel with `ground` SHALL give way to the others. A channel with no range SHALL go from 1 % to 99.8 % of the values of the smallest level. The header SHALL tell the shown part and the range of each channel. The PNG SHALL hold only pixels, and no text of the file.

#### Scenario: A marker inside a nucleus
- **WHEN** a pixel has the full light of a marker and of a stain of the nuclei with `ground`
- **THEN** it has the color of the marker

#### Scenario: A part of a large image
- **WHEN** a client asks for a box of 100 × 200 pixels at the edge of an image of 5,000 × 3,000 pixels
- **THEN** the picture has each pixel of the box as a square of 3 × 3 pixels

#### Scenario: The label of a slide
- **WHEN** a client asks for the picture of the image `label image` of an OME-TIFF
- **THEN** the answer is 404 `not_found`

#### Scenario: A label that the file calls a level
- **WHEN** a smaller level of an OME-TIFF does not have the proportions of the image
- **THEN** it is no level, and no tile and no picture shows it

#### Scenario: Noise
- **WHEN** no compression makes the picture smaller
- **THEN** the PNG has fewer than 3,750,000 bytes
