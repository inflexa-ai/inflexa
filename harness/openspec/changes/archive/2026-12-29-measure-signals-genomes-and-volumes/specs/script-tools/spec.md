## ADDED Requirements

### Requirement: A script measures a signal through measure_signal

When the host gives `askDataReader`, the conversation agent MUST have the script tool `measure_signal`. Without it, the agent MUST have no such tool. For a run of a mass spectrometer, the tool MUST take ions as an m/z with a range in ppm, a level, a precursor, a part of the time in minutes, and a count of windows. For a contact map, it MUST take pairs of places and the size of a bin. The answer MUST name the file, its version, that it is exact, and the range or the whole bins that it took.

#### Scenario: An ion over the run
- **WHEN** a script asks for an m/z with 50 ppm
- **THEN** the answer has the range of m/z, the minute of the highest scan, the area, and the mean in each window

#### Scenario: An ion with no signal
- **WHEN** no scan has a peak in the range
- **THEN** the answer names the nearest high peak and how many ppm away it is

#### Scenario: No scan
- **WHEN** no scan is of the asked level, time, and precursor
- **THEN** the answer says how many scans the level has

#### Scenario: The contacts between two places
- **WHEN** a script asks for `chrIV:1-500,000` and `IV:1-500,000`
- **THEN** both are the same place, and the answer has the contacts in the whole bins

#### Scenario: The size of the bins
- **WHEN** a script names no size, and the smallest bins of the file are too many for the places
- **THEN** the tool takes the smallest size that fits, and the answer names it
- **AND** a size that the file does not have gives an error with the sizes of the file

#### Scenario: Places with no contact
- **WHEN** the file has no contact between two places
- **THEN** the answer says that such a part can be one that nobody can sequence

#### Scenario: A question of the other kind
- **WHEN** a script asks for ions in a contact map
- **THEN** the call fails, and the error says what the file has

### Requirement: A script measures places of a genome through measure_genome

When the host gives `askDataReader`, the conversation agent MUST have the script tool `measure_genome`. Without it, the agent MUST have no such tool. The tool MUST take a BAM or a VCF file and places as `chr17:7,661,779-7,687,550`. It MUST find the index beside the file. `chr17` and `17` MUST be the same sequence. The answer MUST name the assembly of the file from the length of its chromosome 1, or say that it is unknown.

#### Scenario: An exon
- **WHEN** a script asks for an exon in a BAM file
- **THEN** the answer has the depth, the share of the bases with enough reads, and the parts with fewer
- **AND** the call record names the file and its index with their versions

#### Scenario: A place with no read
- **WHEN** no read is at a place
- **THEN** the answer says so, and that the sequencing can leave the place out or that the place is of another assembly than the one of the file

#### Scenario: The variants at a gene
- **WHEN** a script asks for a gene in a VCF file, and at most 2 variants
- **THEN** the counts are whole, the answer lists 2, and it says that the list is not whole

#### Scenario: A place with no variant
- **WHEN** the file lists no variant at a place
- **THEN** the answer says that this does not show that somebody sequenced the place

#### Scenario: A place of another assembly
- **WHEN** a place ends after the end of its sequence
- **THEN** the call fails, and the error names the length and the other assembly as a cause

#### Scenario: A file with no lengths
- **WHEN** a VCF names its sequence `17` and gives no length, and a script asks for `chr17:1-10`
- **THEN** the question goes to the sequence `17`

#### Scenario: A file with no index
- **WHEN** a file has no index beside it, and the reader finds it too large
- **THEN** the error names the index that is missing

### Requirement: A script measures a part of a scan through measure_volume

When the host gives `askDataReader`, the conversation agent MUST have the script tool `measure_volume`. Without it, the agent MUST have no such tool. The tool MUST take a NIfTI file or the folder of a DICOM series, and a mask file or the shape of a drawn region. It MUST find no lesion itself. The answer MUST name the scan and the mask with their versions, the volume in mm³, and the unit of the brightness, or say that the file has none.

#### Scenario: A lesion with a mask
- **WHEN** a script gives the folder of a series and a mask
- **THEN** the reader gets each slice and then the mask, and the answer has the size and the brightness of each label

#### Scenario: The version of a series
- **WHEN** one slice of the series gets another version
- **THEN** the version in the answer is another one

#### Scenario: A drawn region
- **WHEN** a script gives the place of a region from `read_file_regions`
- **THEN** the reader gets the plane, the corners, and the last slice, and no mark of the saved region

#### Scenario: Nothing in the mask
- **WHEN** the mask marks no voxel, or lies beside the scan
- **THEN** the answer says which of the two it is, and gives no size of 0 with no reason

#### Scenario: One slice of a series
- **WHEN** a script gives the path of one slice, and the folder has more of them
- **THEN** the call fails, and the error names the folder

#### Scenario: A slice in a large folder
- **WHEN** the other slices are not in the first page of the folder
- **THEN** the tool still names the folder in place of an answer

#### Scenario: Too many slices
- **WHEN** the folder has more slices than one grant can name
- **THEN** the call fails before a read

### Requirement: A question to the data reader ends in time

A call of a script tool over the data reader SHALL end 110 seconds after its start, with all its waits and reads. The error then SHALL say that a smaller question or an analysis run helps.

#### Scenario: A reader that takes too long
- **WHEN** the data reader does not answer, or the call waits for its place
- **THEN** the call ends with an error at its limit

## MODIFIED Requirements

### Requirement: The read view decides before the data reader

The tool MUST decide each path through the read view of the session before it asks the host. The host MUST get each file of the question that the tool found, with its root, the path below it, and its version: the file, and then its index, the slices of its series, or its mask. The host MUST decide the right of the person again at each question.

#### Scenario: A file that the person cannot read
- **WHEN** a script names a file of a drive that is not in the view
- **THEN** the call fails, and the host gets no question
- **AND** a host that refuses the file at the question gives the same error
