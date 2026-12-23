# sample-project Specification

## Purpose

One invented study that holds a small, true file or dataset for each type that the platform supports, with a manifest of what a machine and a person must see. It is the shared input for the tests of the harness and the local server, for the viewers, and for a check of a deployment.

## Requirements

### Requirement: The manifest names each file one time

The manifest SHALL hold entries. An entry is one thing that a person opens: a single file, a data file with its index or its other parts, or a folder that is one dataset. Each file of the sample project SHALL be a member of exactly one entry, with its role, its size, and its SHA-256.
#### Scenario: The files and the manifest agree
- **WHEN** the files on the disk are compared with the members of the manifest
- **THEN** each file is a member of one entry with an equal size and an equal hash, and each member is on the disk

### Requirement: An entry says what a reader and a person must see

An entry SHALL give its type, its viewer, its state (whole, empty, cut, or a layout that a reader must refuse), and what a person must see. The types SHALL cover tables, single-cell containers, genome tracks and contact maps, images and slides, radiology volumes, spectra, sequences, trees, structures, reports, documents, code, archives, and the vendor formats that have no viewer. A type for which no free writer exists SHALL be in the manifest with the reason in place of a file.

#### Scenario: A type that no free tool writes
- **WHEN** a reader looks for a vendor slide format in the manifest
- **THEN** the manifest names the format and the reason why no file exists

### Requirement: The files hold one invented study

The data SHALL be invented, and it SHALL agree with itself across the types: the same samples, cells, genes, and reference. No file SHALL hold data of a customer, data of a person, or data under a license that forbids its copy.

#### Scenario: The cells agree across the containers
- **WHEN** the counts of one sample are read from its 10x folder and from the annotated matrix
- **THEN** they are equal

#### Scenario: Each track has data at the same place
- **WHEN** a reader opens the locus of the manifest in each alignment, variant, interval, and signal file
- **THEN** each file gives at least one record

### Requirement: One command makes the same bytes again

One command SHALL make the files and the manifest in the repository, and SHALL replace no other file. Two runs on one platform SHALL give equal bytes. A run on another platform SHALL give the same content and the same expectations.

#### Scenario: Two runs
- **WHEN** the command runs two times on one platform
- **THEN** the second run changes no byte

### Requirement: An independent reader opens each file

One command SHALL open each whole entry with a reader that did not write it, and SHALL compare the numbers of the manifest with what the reader gives. A whole entry with no such reader SHALL fail the command. A cut file and a file with an unknown layout SHALL make the reader fail for that reason. Only a CRAM file SHALL have a reader of the library that wrote it, and its reads SHALL be those of the alignment of the same sample.

#### Scenario: A number that is not true
- **WHEN** the manifest says 600 cells and the file holds 599
- **THEN** the command fails and names the entry

### Requirement: The harness finds the datasets and the groups of the manifest

The listing, the detection of datasets, and the grouping by name SHALL run over the files on a disk with no model, and SHALL give the datasets, the groups, and the missing index files of the manifest. The manifest SHALL give the kind that the harness detects apart from the type. A file that a group holds only because of its name SHALL be marked in the manifest, thus a person can tell the group of the names from the group of the meaning.

#### Scenario: The datasets
- **WHEN** the harness lists the sample project
- **THEN** its datasets are those of the manifest, with the same kind and the same members

#### Scenario: Two types with one kind
- **WHEN** the harness lists an OME-Zarr image and an annotated matrix in Zarr
- **THEN** each one is a Zarr store for the detection, and the manifest gives its own type

#### Scenario: An alignment with no index
- **WHEN** five of six alignments of a group have an index file
- **THEN** the harness names the sixth as the one with a missing index

#### Scenario: The detection of one kind breaks
- **WHEN** the harness no longer finds a DICOM series
- **THEN** the test fails and names the folders of the series

#### Scenario: A name that fits by accident
- **WHEN** an output has a name that fits the pattern of 24 plate files
- **THEN** the group of the names holds it, and the manifest marks it

### Requirement: The local server gives each file

The local server SHALL list each folder of the sample project and SHALL give the bytes of each file, for each name: a long name, a name with spaces and letters outside ASCII, and an empty file.

#### Scenario: Each file through the routes
- **WHEN** a client walks each page of the folder list, with the hidden files, and reads each file
- **THEN** the paths are those of the manifest, and the hash of each body is equal
