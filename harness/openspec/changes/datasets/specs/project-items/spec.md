## ADDED Requirements

### Requirement: A dataset that a step wrote is one item

The harness SHALL record a Zarr store, a 10x folder, and a DICOM series below the `output/` directory of a step as one item with the count of its members, and SHALL record no item for a member. The proof SHALL be that of a dataset of a drive. The `output/` directory itself SHALL be no dataset. The hash of the item SHALL change when a member comes, goes, or changes. The registry of the host SHALL get each file, because the provenance names files.

#### Scenario: A step writes a store
- **WHEN** a step writes `output/cells.zarr` with a `zarr.json` of `zarr_format` 3 and 20 chunk files
- **THEN** the step has one item `output/cells.zarr` of the kind `zarr` with 21 members, and the registry got 21 files

#### Scenario: A 10x folder of a step with another file
- **WHEN** a step writes the three files of a 10x matrix and a `README.md` into `output/sample1/`
- **THEN** `output/sample1` is one item of the kind `10x` with 3 members, and `output/sample1/README.md` has its own item

#### Scenario: A 10x matrix directly in the output directory
- **WHEN** a step writes the three files of a 10x matrix directly into `output/`
- **THEN** each file has its own item

### Requirement: A host reads the datasets of a list of paths

`queryDatasets` SHALL take an analysis or an index root and a list of paths below it. It SHALL give, for each path that is a Zarr store, a 10x folder, or a DICOM series, its kind, the count of its files, its size, and `otherFiles`. Each other path SHALL have no answer, also a data file with its index. `otherFiles` SHALL be true when the owner has another item below the folder. The read SHALL send one statement for each page of at most 1000 paths, and none for an empty list. It checks no access: the host asks only for paths that the person can read.

#### Scenario: A page of a folder
- **GIVEN** an index root with the store `cells.zarr` of 501 files, the folder `raw/` of FASTQ files, and `counts.csv`
- **WHEN** a host asks for the three paths
- **THEN** the answer holds only `cells.zarr`, with the kind `zarr`, 501 files, its size, and `otherFiles` false

#### Scenario: A 10x folder with other files of a person
- **GIVEN** the 10x folder `s1` that also holds `README.md`
- **WHEN** a host asks for `s1`
- **THEN** the answer has 3 files and `otherFiles` true, and a search for `README.md` finds that file

#### Scenario: A folder with a similar name
- **GIVEN** the 10x folder `s1` with no other file, and the file `s1-old/a.csv`
- **WHEN** a host asks for `s1`
- **THEN** `otherFiles` is false

## REMOVED Requirements

### Requirement: The files of a store that a step wrote keep one item each

**Reason**: A dataset of a step is one item. No host selects the files that it uploads by the items of a step.

**Migration**: An embedder uploads the files that it finds in the directory of the step.
