## MODIFIED Requirements

### Requirement: The facts of a file

For an H5AD, H5MU, Loom, 10x HDF5, H5Seurat, or FCS file, for a matrix folder of 10x, and for an RDS or RData file with one Seurat or SingleCellExperiment object, the reader SHALL give: the count of the cells, the count that each read gives (`shown`), the count of the features, the maps with the names of their axes, the columns with their kind (`groups` or `values`), and the count of parts of a read of one feature. The facts SHALL NOT include the names of the cells. A map or a column of an H5MU file SHALL name its modality.

#### Scenario: A file of cells with a map
- **WHEN** a client asks for the facts of an H5AD file with a UMAP, three columns of groups, and two columns of numbers
- **THEN** the answer names the map, the five columns with their kinds, and the counts

#### Scenario: A file with no map
- **WHEN** a client asks for the facts of an H5AD file that has no map
- **THEN** the answer has the counts and an empty list of maps

#### Scenario: Both layouts of text
- **WHEN** one H5AD file stores its text as a plain array and another one as values with a mask
- **THEN** both give the same columns and feature names

#### Scenario: The same study from R
- **WHEN** one study is stored as a Seurat object with the older and with the newer kind of assay, as a SingleCellExperiment object, and as H5Seurat
- **THEN** each file gives the maps, the columns, and the genes that R gives for its object

## ADDED Requirements

### Requirement: The matrix folder of 10x

The reader SHALL open the matrix folder of 10x as cells: a text matrix, its barcodes, and its features, each also in gzip. The barcodes SHALL be the index. The three files SHALL agree on their counts.

#### Scenario: Names with more in front
- **WHEN** the files are `GSM1_matrix.mtx.gz`, `GSM1_barcodes.tsv.gz`, and `GSM1_genes.tsv.gz`
- **THEN** the folder opens

#### Scenario: A folder that is not complete
- **WHEN** the grant does not have the barcodes or the features, or one of them has another count than the matrix
- **THEN** the answer is 422 `unsupported`

#### Scenario: A matrix that is cut
- **WHEN** the matrix has fewer or more numbers than it declares, a place outside of its size, a place two times, or numbers that are in the order neither of the cells nor of the features
- **THEN** a read of the map and of a gene is 422 `unsupported`, and no cell shows a number that is too small

### Requirement: The made map of a 10x matrix

For a matrix of 10x, in a folder or in HDF5, the reader SHALL give the map `Counts and genes` with its two columns `Counts` and `Genes`: the sum of the numbers of a cell, and the count of its genes with a number that is not 0. When the file tells the types of its features, only the type `Gene Expression` SHALL count. When no feature has this type, all SHALL count, and the names SHALL be `Counts and features` and `Features`.

#### Scenario: One sample in both forms
- **WHEN** one sample is stored as a folder and as HDF5
- **THEN** both give the same facts, the same map, the same columns, and the same numbers of a gene

#### Scenario: A sample with proteins
- **WHEN** a matrix has genes and antibodies
- **THEN** the counts and the genes of a cell come only from its genes, and a read of an antibody still gives its numbers

### Requirement: The events of a cytometer

The reader SHALL open FCS 2.0, 3.0, and 3.1 files as cells: one cell for each event, and one column of values for each channel. The name of a column SHALL have the marker and the detector, and no two columns SHALL have one name. The map SHALL be the forward against the side scatter, or the first two channels. An axis SHALL have the name of its column.

#### Scenario: A panel
- **WHEN** an FCS file has a forward and a side scatter, a time, and two markers
- **THEN** the facts have the five columns, one map of the scatter, no features, and a `cofactor` of 150 only for the two markers

#### Scenario: A mass cytometer
- **WHEN** the instrument of an FCS file is a mass cytometer
- **THEN** the `cofactor` of its channels is 5

#### Scenario: Two channels against each other
- **WHEN** a client reads two columns and the map with one limit
- **THEN** entry `i` of each is the same event

### Requirement: The values of an event

The values SHALL be linear. The reader SHALL undo a logarithm that the file declares, and take the spillover away when the file has a matrix that names its channels. A file with no matrix, with only the names of one, or with a matrix that names none of its channels, SHALL give the stored linear values. It SHALL refuse with `unsupported` a file whose events it cannot decode, and never give a part of them as all.

#### Scenario: Spillover
- **WHEN** a file has a matrix of its spillover
- **THEN** each channel of the matrix has the compensated values, also in the map and in a region, and each other channel has the stored ones

#### Scenario: Values that are already compensated
- **WHEN** a file has the channel `Comp-FITC-A` and a matrix that names only `FITC-A` and `PE-A`
- **THEN** the values are the stored ones

#### Scenario: A matrix that the reader cannot use
- **WHEN** the matrix names only some channels that the file has, has another count of numbers than it declares, or has no inverse
- **THEN** the answer is 422 `unsupported`

#### Scenario: A logarithm with no range
- **WHEN** a channel declares decades and no valid range
- **THEN** the answer is 422 `unsupported`

#### Scenario: An old instrument
- **WHEN** a channel of integers has 4 decades and an offset of 1
- **THEN** its values are from 1 to 10,000

#### Scenario: A file with fewer events than it declares
- **WHEN** an FCS file is cut
- **THEN** the answer is 422 `unsupported`
