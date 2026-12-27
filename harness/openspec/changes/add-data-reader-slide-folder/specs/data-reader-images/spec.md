# Spec Delta

## ADDED Requirements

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

A scanner takes photos that overlap. The reader SHALL put each photo at the place that the file gives it. Where photos overlap, the one that comes later in the grid SHALL show. A place that no photo covers SHALL have the background color of the file. In a smaller level, a pixel SHALL have the value of the nearest stored pixel. A slide with no table of places SHALL have its pictures side by side.

#### Scenario: Two photos that overlap
- **WHEN** two photos overlap by some pixels
- **THEN** a tile over the overlap has the pixels of the later photo there, and no line between the photos

#### Scenario: A photo that the scanner left out
- **WHEN** the scanner marks a photo as not taken
- **THEN** its place has the background color, and the other photos are at their places

#### Scenario: A packed table of places
- **WHEN** a slide has its table of places packed, as newer scanners write it
- **THEN** each photo is at its place

#### Scenario: A smaller level
- **WHEN** one stored picture of a smaller level holds many photos
- **THEN** each photo is at its own place in this level, and no place inside the scanned area has the background color

### Requirement: A slide that is not complete

The reader SHALL refuse a slide with `unsupported` when a file of its folder that the read needs is not in the grant, when its index does not agree with its settings, when a smaller level has no picture for a photo of the full image, or when it stores more than one filter in one color. It SHALL NOT show the background color in the place of a stored picture that it cannot read.

#### Scenario: Only the first file
- **WHEN** the grant has the `.mrxs` file and no file of the folder
- **THEN** the answer to the facts is 422 `unsupported`

#### Scenario: One missing data file
- **WHEN** the grant has no data file for the pictures of a tile
- **THEN** the read of this tile is 422 `unsupported`, and a tile whose pictures are there opens

#### Scenario: A broken index
- **WHEN** the index has a chain of pages that comes back to its start, a picture outside of its file, a cell outside of the grid, or the name of another slide
- **THEN** the answer is 422 `unsupported` or `too-large`, and a read of another file is not disturbed

### Requirement: The storage of a slide

The count of waits for the storage SHALL NOT grow with the count of the pictures of a view.

#### Scenario: A view of a slide
- **WHEN** a client reads 12 tiles that need more than 50 stored pictures
- **THEN** the reader waits for the storage at most 5 times
