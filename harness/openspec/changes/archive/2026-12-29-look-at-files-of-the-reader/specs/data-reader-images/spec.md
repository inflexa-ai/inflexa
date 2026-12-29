## ADDED Requirements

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
