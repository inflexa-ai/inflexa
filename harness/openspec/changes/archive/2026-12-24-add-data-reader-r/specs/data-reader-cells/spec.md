# Spec Delta

## MODIFIED Requirements

### Requirement: The facts of a file

For an H5AD, H5MU, Loom, 10x HDF5, or H5Seurat file, and for an RDS or RData file with one Seurat or SingleCellExperiment object, the reader SHALL give: the count of the cells, the count that each read gives (`shown`), the count of the features, the maps with the names of their axes, the columns with their kind (`groups` or `values`), and the count of parts of a read of one feature. The facts SHALL NOT include the names of the cells. A map or a column of an H5MU file SHALL name its modality.

#### Scenario: A file of cells with a map
- **WHEN** a client asks for the facts of an H5AD file with a UMAP, three columns of groups, and two columns of numbers
- **THEN** the answer names the map, the five columns with their kinds, and the counts

#### Scenario: A file with no map
- **WHEN** a client asks for the facts of a 10x HDF5 file
- **THEN** the answer has the counts and an empty list of maps

#### Scenario: Both layouts of text
- **WHEN** one H5AD file stores its text as a plain array and another one as values with a mask
- **THEN** both give the same columns and feature names

#### Scenario: The same study from R
- **WHEN** one study is stored as a Seurat object with the older and with the newer kind of assay, as a SingleCellExperiment object, and as H5Seurat
- **THEN** each file gives the maps, the columns, and the genes that R gives for its object

### Requirement: The reader finds the format

The reader SHALL find the format from the content of the file, and not only from its name. The facts SHALL name the viewer that the file is for.

#### Scenario: A wrong name
- **WHEN** a 10x HDF5 file has the name `cells.h5ad`
- **THEN** the facts are the ones of the 10x HDF5 file, and they name the viewer of cells

#### Scenario: Each compression of R
- **WHEN** R wrote the same object with gzip, bzip2, xz, and no compression
- **THEN** each file gives the same answers

## ADDED Requirements

### Requirement: The cells of an object of R

In a Seurat object, the reader SHALL match the cells of a map and of a matrix with the cells of the study by their names. In a SingleCellExperiment object, the parts have one order, thus the place of a cell decides, as in R. A cell that a map does not have SHALL have no coordinate.

#### Scenario: A map of some cells
- **WHEN** a reduction of a Seurat object has only half of the cells, in another order
- **THEN** each of these cells has its own coordinate, and the others have none

#### Scenario: An assay of some cells
- **WHEN** the active assay of a Seurat object has only half of the cells, in another order
- **THEN** each of these cells has its own number of a gene, and the others have none

#### Scenario: A map that does not name its cells
- **WHEN** a reduction in an H5Seurat file has fewer cells than the study
- **THEN** the facts do not name this map

### Requirement: The genes of an object of R

A gene SHALL come from the normalized layer of the active assay, or from its counts when it has no normalized layer. When the numbers of an object are not in the file, or are in more than one part, the facts SHALL give 0 parts, and the maps and the columns SHALL still work.

#### Scenario: An object after its analysis
- **WHEN** a Seurat object also has scaled numbers for its variable genes, and these end after the first 1 GiB of the unpacked file
- **THEN** a read of a gene does not count them against its memory, and it gives the normalized numbers

#### Scenario: A large dense layer that a gene needs
- **WHEN** the normalized layer of the newer kind of assay is dense, and it ends after the first 1 GiB of the unpacked file
- **THEN** the facts give 0 parts, a read of a gene is refused, and the maps and the columns still work

#### Scenario: An assay in more than one part
- **WHEN** the active assay has one normalized layer for each sample
- **THEN** the facts give 0 parts, a read of a gene is refused, and the maps and the columns still work

#### Scenario: Two studies in one file
- **WHEN** an RData file has two Seurat objects
- **THEN** the facts name the viewer of a summary, which lists both

### Requirement: A file with no index has a bound

An R file has no index, thus each read goes through the whole file. The reader SHALL refuse an R file above 512 MiB with `too-large` before it fetches a byte. The reader SHALL have a bound for the unpacked size, for each length, for the count of the parts, and for the depth of an object, and it SHALL examine each one before it takes memory for it. When a read of a gene needs too much memory, the reader SHALL refuse only this read, and the maps and the columns SHALL still work.

#### Scenario: A file that unpacks without end
- **WHEN** a file of 1 MB unpacks to more than the bound
- **THEN** the answer is `too-large`, and the memory of the reader stays below its limit

#### Scenario: A length that the file does not have
- **WHEN** a vector declares more entries than the rest of the file holds
- **THEN** the answer is `unsupported` or `too-large`, and the reader takes no memory for them

#### Scenario: A very deep object
- **WHEN** an object holds a list in a list 100,000 times
- **THEN** the answer is `too-large`, and no process crashes
