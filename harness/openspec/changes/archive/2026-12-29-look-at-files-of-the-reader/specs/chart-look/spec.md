## MODIFIED Requirements

### Requirement: A look says when only the app can draw a file

For a genome, a structure, and a document, `look` MUST give a reason. The same is true for a map of cells, an image with channels, and a scan when the host has no data reader. The reason MUST say that the agent did not see the file and cannot say what it shows, and that the person sees it with `show`. A picture file that the agent names as an image with channels MUST give a reason with the correct kind.

#### Scenario: A genome

- **WHEN** the agent looks at a genome
- **THEN** the result holds the reason, and it has no picture

## ADDED Requirements

### Requirement: The agent looks at an image, a scan, and a map of cells

When the host has a data reader, `look` MUST draw an image with channels, a slide, one slice of a scan, and a map of cells. A member that the agent does not name MUST stay as the person has it when they have the file open, and else it MUST have the default of the app. The result MUST name what the picture shows: the image, its part, its channels with their colors and ranges, the slice with its place, its window, and the side of the patient at the left, or the map with its color. `leftOut` MUST name each member that the view sets and the picture does not show. After the draw, a look MUST ask again for the right of the person to each file that the reader got, at the version that the reader got. The picture MUST go to the model and into the stored thread, and into no log and no error.

#### Scenario: An image as the app opens it

- **WHEN** the agent looks at an image with the channels `DAPI`, `PanCK`, and `CD8`
- **THEN** the picture has the three channels in the colors of the app, and the result has their ranges

#### Scenario: One stain alone, zoomed in, over the open view

- **GIVEN** an open image with a range for `CD8`
- **WHEN** the agent names the channel `CD8` and a camera
- **THEN** the picture shows this part with this channel, in the range of the person

#### Scenario: The label of a slide

- **WHEN** the agent names the label of a slide as the image
- **THEN** the result is a reason with the images of the file, and no read asks for the label

#### Scenario: The folder of a series gives each of its slices to the reader

- **WHEN** the agent looks at the folder of a DICOM series
- **THEN** the reader gets each slice, and no other file of the folder

#### Scenario: A gene on the cells of a filter

- **WHEN** a view of cells has a gene as its color, a filter of a column, and a filter of a region on the shown map
- **THEN** the picture has only the cells that pass, and the facts give their count

#### Scenario: A sample of a large file

- **WHEN** the file has 1,000,000 cells
- **THEN** the picture has at most 50,000 of them, and the result says that its counts are of a sample

#### Scenario: The person loses the right to one slice while the reader draws

- **WHEN** the person can read the folder of a series, and not one of its slices any more
- **THEN** the result is a reason, and it has no picture

#### Scenario: Another file at the path of a slice

- **WHEN** a slice has another version, or a folder is at its path, after the reader drew it
- **THEN** the result is a reason, and it has no picture

### Requirement: No photo of a slide label

A scanner can write the photo of the label of a slide as a file of its own, and the label can have the name of a patient. `look` and `measure_image` MUST NOT open a picture file whose name has the word `label`, `macro`, or `barcode`, when a slide file (SVS, NDPI, SCN, MRXS, CZI, or OME-TIFF) lies in the same folder. When the host does not list the whole folder, the file MUST count as one beside a slide. The reason MUST say that the file looks like such a photo and can hold data of a patient. `show` still gives the file to the person.

#### Scenario: The photo of a slide label beside its slide

- **WHEN** the agent looks at `S01_label.tif` or `S01-Macro.png`, and `S01.svs` lies beside it
- **THEN** the result is the reason, it has no picture, and no read of the file starts

#### Scenario: Another name, or no slide beside it

- **WHEN** the agent looks at `labels.ome.tif` or `overview.ome.tif` beside a slide, or at `label.ome.tif` in a folder with no slide
- **THEN** the agent sees the picture

### Requirement: No picture is no finding

When the data reader does not draw a file, `look` MUST say that the agent did not see it, with the reason. This is true for an older reader, a file that it does not open, a view that names what the file does not have, a condition that the picture cannot take, and an answer that is no PNG of at most 1,024 × 768 pixels and 3,750,000 bytes.

#### Scenario: A reader that does not draw

- **WHEN** the reader answers `bad_request` to the new read
- **THEN** the result says that the agent did not see the file and cannot say what it shows

#### Scenario: A view that the picture cannot have

- **WHEN** a filter is a region of another map than the shown one
- **THEN** the result is a reason with the names of the two maps, and it has no picture

### Requirement: The type of an answer tells its form

The answer of the data reader MUST be JSON with the type `application/json`, or the bytes of a read with the type `application/octet-stream`. An answer of another type, and an error with another type than `application/json`, MUST count as no answer. An answer above 6 MiB MUST stop the read, and it MUST count as too large.

#### Scenario: A page between the host and the reader

- **WHEN** a gateway answers with `text/html` and the text of a JSON error
- **THEN** the answer is `unavailable`
