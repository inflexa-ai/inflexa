## MODIFIED Requirements

### Requirement: A dataset of a drive is one item

The harness SHALL record a Zarr store, a 10x folder, a data file with its index, and a DICOM series of an index root as one item with the count of its members, and SHALL record no item for a member. It SHALL prove each one from its names and from bounded reads of metadata, never from a folder name alone. The metadata of a Zarr store SHALL name `zarr_format` 2 or 3 at its top level, as a whole value. In a folder with two or more `.dcm` files, these SHALL be the slices of a series, and no other file. In each other folder, the slices SHALL be the `.dcm` files, the `.ima` files, and the files with no `.` in their names, but not `DICOMDIR` and `README`, whatever the case of the letters. The harness SHALL read at most four slices of a folder, and it SHALL read the folders with the other names of slices after each other candidate. The item of a series SHALL say whether its slices are only `.dcm` files. That fact and the names of the files SHALL decide which files are its members, also for a file that no read covered, for a listing that does not prove the folder, for the version of a read, and for the origin of a file. A listing that stops SHALL NOT turn a series of only `.dcm` slices into one with other names, and SHALL NOT change a series with other names that it does not prove. A lookup of a file by its path SHALL take the item of the file before the item of its folder, and a file that is no member SHALL get nothing from the item of the folder. A candidate with no proof SHALL stay files. The version of a dataset SHALL change when a member comes, goes, or changes.

#### Scenario: A Zarr store with no suffix
- **GIVEN** a folder `cells` with a `zarr.json` of `zarr_format` 3 and 500 chunk files
- **WHEN** the harness lists the drive
- **THEN** one item `cells` of the kind `zarr` stands for the 501 files

#### Scenario: A folder that only has the name of a store
- **GIVEN** a folder `old.zarr` with two CSV files and no metadata
- **THEN** each CSV file has an item, and no dataset exists

#### Scenario: A 10x folder with another file
- **GIVEN** a folder with `matrix.mtx.gz`, `barcodes.tsv.gz`, `features.tsv.gz`, and `web_summary.html`
- **THEN** the folder is one item of the kind `10x` with 3 members, and `web_summary.html` has its own item

#### Scenario: A BAM file with its index
- **GIVEN** `s1.bam` with `s1.bam.bai`, and `s2.bam` with no index
- **THEN** `s1.bam` is an item of the kind `indexed` with 2 members, `s2.bam` is a file, and `s1.bam.bai` has no item

#### Scenario: Two series in one DICOM folder
- **GIVEN** a folder of `.dcm` files whose sampled files name two series
- **THEN** each file has its own item

#### Scenario: A changed chunk changes the dataset
- **WHEN** one chunk of a store gets a new version, and a trigger runs
- **THEN** the item of the store has another version

#### Scenario: Slices with no extension
- **GIVEN** a folder with `I10` and `I20` of one series, and a `README`
- **THEN** the folder is one item of the kind `dicom` with 2 members, and `README` has its own item

#### Scenario: Files with no extension that are no slices
- **GIVEN** a folder with the text files `chr1` and `chr2`
- **THEN** each file has its own item

#### Scenario: One slice beside other data
- **GIVEN** a folder with the slice `I1` and two CSV files
- **THEN** each file has its own item

#### Scenario: Slices of the two kinds of names
- **GIVEN** a folder with `1.dcm` and `2.dcm` of one series, and `I10`
- **THEN** the item of the folder has 2 members, and `I10` has its own item

#### Scenario: The slices of a folder do not read
- **GIVEN** an item `ct` of the kind `dicom`, with the Zarr store `ct/seg2` below it and the file `ct/I10` beside its `.dcm` slices
- **WHEN** a listing cannot read the slices
- **THEN** the items `ct`, `ct/seg2`, and `ct/I10` stay

#### Scenario: A listing stops inside a series
- **GIVEN** an item `ct` of the kind `dicom` with the slices `ct/1.dcm` and `ct/2.dcm`, and `ct/I10` with its own item
- **WHEN** a listing stops after `ct/1.dcm`, or after `ct/I10`
- **THEN** the items `ct` and `ct/I10` stay

#### Scenario: A new file beside the slices of a series
- **GIVEN** an item `ct` of the kind `dicom` with the slices `ct/1.dcm` and `ct/2.dcm`
- **WHEN** a listing stops after `ct/1.dcm` and the new file `ct/I10`
- **THEN** the item `ct` keeps its version and its 2 members, and `ct/I10` has its own item

#### Scenario: A listing stops inside a series with no extension in its names
- **GIVEN** an item `ct` of the kind `dicom` with the slices `ct/I10`, `ct/I20`, and `ct/I30`
- **WHEN** a listing stops after `ct/I10`
- **THEN** the item `ct` keeps its version and its 3 members

#### Scenario: A listing stops after two `.dcm` files of a series with other names
- **GIVEN** an item `ct` of the kind `dicom` with the slices `ct/I10`, `ct/I20`, and `ct/I30`
- **WHEN** a listing stops after the new slices `ct/1.dcm` and `ct/2.dcm`, and `ct/I10`
- **THEN** the item `ct` has 2 members, and `ct/I10` has its own item

#### Scenario: A read of a file that is no member
- **GIVEN** an item `ct` of the kind `dicom` with only `.dcm` slices, and no item for `ct/I10`
- **WHEN** a step reads `ct/I10`
- **THEN** the lineage has no edge for that read, and never one with the version of `ct`
