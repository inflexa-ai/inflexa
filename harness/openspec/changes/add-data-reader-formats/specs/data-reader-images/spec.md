## ADDED Requirements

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
