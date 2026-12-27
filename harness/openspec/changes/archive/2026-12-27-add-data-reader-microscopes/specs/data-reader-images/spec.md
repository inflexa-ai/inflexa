# Spec Delta

## ADDED Requirements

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

## MODIFIED Requirements

### Requirement: The facts of an image file

For an OME-TIFF, a plain TIFF or BigTIFF, a TIFF of ImageJ, an Aperio SVS file, a Hamamatsu NDPI file, or a file of a microscope that this capability names, the reader SHALL name the viewer `tiles`. It SHALL give for each image a name that no other image of the file has, its kind (`image`, `label`, or `overview`), the size of each level with the full image first, the size of a tile, and the counts of the planes and the times. It SHALL give the size of a pixel in micrometers or `null`, and the pixels as `color` or as named channels of one type.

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
