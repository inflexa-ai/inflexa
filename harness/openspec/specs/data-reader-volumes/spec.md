# data-reader-volumes Specification

## Purpose
The data reader tells how large and how bright a marked part of a scan is, from a place near the data. It finds no part itself.

## Requirements

### Requirement: The facts of a volume

For a NIfTI file and for a DICOM series, the reader SHALL name the viewer `volume`, and give the count of the voxels on each side, the sides of a voxel in mm, and the unit of the values when the file has one. The slices of a series can come in any order. Slices of more than one series, and slices with uneven gaps, SHALL give 422 `unsupported`. A file whose image type is `LABEL` or `OVERVIEW`, or that says that the label is in the image, SHALL also give it, because the label of a slide can have the name of a patient.

#### Scenario: The label of a slide in DICOM
- **WHEN** a grant has a DICOM file with the image type `LABEL`
- **THEN** the answer is 422 `unsupported`

#### Scenario: A series in another order
- **WHEN** a grant has the slices of a series in the order of their names, and not of their places
- **THEN** the facts are the ones of the whole block

#### Scenario: Two series in one grant
- **WHEN** a grant has slices of two series
- **THEN** the answer is 422 `unsupported`

### Requirement: The numbers of a part of a volume

A read `volume` SHALL measure the voxels in a mask or in a shape on the slices of one plane. The mask is the last file of the grant: a NIfTI with labels, or a DICOM segmentation. The size SHALL come from the voxels of the mask. The values SHALL come from the voxels of the scan: a voxel of the scan SHALL belong to the label of the mask voxel that its middle lies in, and it SHALL count one time.

#### Scenario: A CT with the segmentation of a tumor
- **WHEN** a client asks for a series with its segmentation
- **THEN** the volume and the values are the ones that `highdicom` and `numpy` give

#### Scenario: A mask on each second slice
- **WHEN** a segmentation has frames only on each second slice of its grid
- **THEN** the volume is the one of its voxels, and not of the gaps between its frames

#### Scenario: A mask in other coordinates
- **WHEN** a segmentation has another frame of reference than the series, or the series has none
- **THEN** the answer is 422 `unsupported`

#### Scenario: A segmentation with a wrong step
- **WHEN** the frames of a segmentation do not lie on a count of its declared steps
- **THEN** the answer is 422 `unsupported`

#### Scenario: A segmentation with no step
- **WHEN** a segmentation does not tell the step of its grid, and its frames do not touch each other
- **THEN** the answer is 422 `unsupported`

#### Scenario: Large numbers
- **WHEN** a scan has whole numbers above 16,777,216
- **THEN** the lowest, the median, and the highest value are exact

#### Scenario: A mask with other voxels
- **WHEN** a mask is turned, coarser, or at an angle to the scan
- **THEN** the values are the ones of the scan voxels with their middle in a voxel of the label, the volume is the one of the mask, and the answer says that the grids differ

#### Scenario: A mask beside the scan
- **WHEN** the mask lies outside of the scan
- **THEN** the part has 0 measured voxels, and its mean is null and not 0

#### Scenario: A drawn shape
- **WHEN** a client gives the corners of a shape on an axial, a coronal, or a sagittal slice
- **THEN** the voxels with their middle in the shape count, on each slice up to the last one

#### Scenario: A mask of a whole body
- **WHEN** a mask has 100 labels over 512 × 512 × 600 voxels
- **THEN** the answer has each label. The largest ones can have a median of null, and never a wrong one

#### Scenario: A mask of shares
- **WHEN** the mask has numbers that are not whole
- **THEN** the answer is 422 `unsupported`

### Requirement: The parts of a mask

For each label the answer SHALL have the volume in mm³, the box around it, its separate pieces, and the mean, the deviation, the lowest, the median, and the highest value of the scan. With `piece`, the answer SHALL measure each separate piece, at most the 50 largest.

#### Scenario: More than one lesion with one label
- **WHEN** a label has two parts that do not touch, and the read asks for pieces
- **THEN** the answer has the size and the values of each one, the largest first

### Requirement: One slice of a scan

The read `slice` SHALL draw an axial, a coronal, or a sagittal slice as one PNG of at most 1,024 × 768 pixels, in the proportions of the body. The right of the patient SHALL be at the left of an axial and of a coronal slice, and the back at the left of a sagittal one, for each order of the voxels in the file. The slices SHALL count from the left, the back, and the feet of the patient. With no window, the slice SHALL take the one of the file, else soft tissue for a CT, else 1 % to 99.8 % of its values. A slice whose numbers do not fit into the memory SHALL give `too-large` before the reader takes it. A DICOM file that says that a text is in its pixels SHALL give no slice, because the text can be the name of the patient.

#### Scenario: A text in the pixels
- **WHEN** a file of a series has `BurnedInAnnotation` of `YES`
- **THEN** a slice gives 422 `unsupported`, and a read `volume` still gives its numbers

#### Scenario: Two files of one scan with another order of the voxels
- **WHEN** the axes of a scan are stored in another order or in the other direction
- **THEN** the slice shows the same side of the patient at the same place

#### Scenario: A place on a slice
- **WHEN** a client gives a point in mm of the patient
- **THEN** the picture is the slice through this point, and one outside of the scan gives 400
