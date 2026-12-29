## ADDED Requirements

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
