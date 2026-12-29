# data-reader-cells Specification

## Purpose

The data reader gives a viewer the parts of a large file of cells that it draws, as bounded typed arrays, from a place near the data.

## Requirements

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

### Requirement: The reader finds the format

The reader SHALL find the format from the content of the file, and not only from its name. The facts SHALL name the viewer that the file is for.

#### Scenario: A wrong name
- **WHEN** a 10x HDF5 file has the name `cells.h5ad`
- **THEN** the facts are the ones of the 10x HDF5 file, and they name the viewer of cells

#### Scenario: Each compression of R
- **WHEN** R wrote the same object with gzip, bzip2, xz, and no compression
- **THEN** each file gives the same answers

### Requirement: Typed reads

The reader SHALL give the two coordinates of each shown cell for a map, and for a column either the index of the group of each cell with the names of the groups, or a number for each cell. A cell with no group SHALL have the index -1, and a cell with no number SHALL have `NaN`. A number of a column SHALL be equal to the number in the file. A coordinate of a map SHALL be the nearest 32-bit float.

#### Scenario: A column of groups
- **WHEN** a client reads a column of groups in which some cells have no group
- **THEN** the answer has one index for each shown cell, the names one time each, and -1 for the cells with no group

#### Scenario: A name that the file does not have
- **WHEN** a client asks for a map or a column by a name that the facts do not list
- **THEN** the answer is 404 `not_found`, and the name reaches no path of the file

### Requirement: One feature

The reader SHALL give the number of each shown cell for a feature that it finds by its ID or by its symbol, for a matrix stored by cell, by feature, or dense. A feature that the file does not have SHALL give 404 `not_found`. When a read of the feature needs more than the bound of one read, the facts SHALL give a count of parts, and the parts together SHALL be equal to the whole.

#### Scenario: The same gene from both layouts
- **WHEN** two files hold the same numbers, one stored by cell and one by gene
- **THEN** a read of the same gene gives the same numbers from both

#### Scenario: A gene in parts
- **WHEN** the facts give 8 parts, and a client reads each part of a gene
- **THEN** the parts in their order are the number of each shown cell, with no cell missing or doubled

#### Scenario: A matrix that is too large
- **WHEN** a read of one gene needs more than 16 parts
- **THEN** the facts give 0 parts, a read of a gene is refused with `too-large`, and the maps and the columns still work

### Requirement: The search for a feature

The reader SHALL give at most 50 feature names that hold the text of the search, without regard to case, with an exact name first and a name that starts with the text before the others.

#### Scenario: A search
- **WHEN** a client searches `cd3` in a file with `CD3E`, `CD3D`, and `ACD3`
- **THEN** the answer has `CD3D` and `CD3E` before `ACD3`

### Requirement: The sample

Each read SHALL take the most cells that the viewer accepts, up to 500,000. When the file or the region holds more, the reader SHALL give exactly as many cells as the limit, spread evenly over all of them in the order of the file, and SHALL give both counts. All reads of one file version with the same limit and the same region SHALL give the same cells in the same order.

#### Scenario: More cells than the limit
- **WHEN** a client reads a map and a column of a file of 1,000,000 cells with a limit of 500,000
- **THEN** both answers have 500,000 entries for the same cells in the same order, and say that the file has 1,000,000

#### Scenario: A limit that does not divide the count
- **WHEN** a client reads a map of 700,001 cells with a limit of 500,000
- **THEN** the answer has exactly 500,000 cells, and they come from the start, the middle, and the end of the file

### Requirement: The cells of a region

Each read SHALL take a region: a map and a rectangle on it. The read then SHALL give only cells inside of the rectangle, from all cells of the file and not from the sample of the whole map.

#### Scenario: A region with fewer cells than the limit
- **WHEN** a client reads a map and a column for a rectangle that holds 17,689 of 1,000,000 cells
- **THEN** both answers have all 17,689 cells, and `shown` is equal to the count of the region

#### Scenario: An empty region
- **WHEN** no cell is inside of the rectangle
- **THEN** the answer is a success with 0 cells

### Requirement: A compact bounded answer

An answer with a number for each cell SHALL be binary: a header with the names, types, and lengths of the arrays, and then the arrays. No answer SHALL be larger than 5 MB. A read that needs more than 512 MiB of the file SHALL be refused with `too-large` before the reader fetches these bytes.

#### Scenario: The largest map
- **WHEN** a client reads a map with 500,000 shown cells
- **THEN** the answer is smaller than 5 MB

#### Scenario: A declared size above the bound
- **WHEN** a file of 2 kB declares a compressed map of 10,000,000,000 cells
- **THEN** the read is refused, and the memory of the reader stays below its limit

### Requirement: A file that the reader cannot show

The reader SHALL answer `unsupported` for a file that is cut, is not HDF5, has another layout, or uses a compression that the reader does not have. It SHALL answer `file_changed` when the storage no longer gives the version of the grant, and `storage_failed` for another failure of the storage. A client can try again only after `storage_failed`, `busy`, and `grant_expired`.

#### Scenario: A cut file
- **WHEN** a client asks for the facts of an H5AD file whose end is missing
- **THEN** the answer is `unsupported`

#### Scenario: Places, codes, or a mask of another form
- **WHEN** an array of the file that holds places, codes, or a mask has another kind of numbers, another shape, a number outside of its bounds, or an order that its format does not permit, or a list of feature names has another count than the matrix
- **THEN** no read that uses this array gives an answer with values

#### Scenario: A sparse matrix of an encoding that the reader does not know
- **WHEN** the encoding of a sparse matrix is not `csr_matrix` and not `csc_matrix`
- **THEN** the answer is `unsupported`

#### Scenario: Numbers after the last pointer
- **WHEN** a sparse matrix stores more numbers than its pointers name
- **THEN** a read of a gene gives the same numbers as without them

#### Scenario: The storage fails one time
- **WHEN** the storage answers one range with 503 and then answers it
- **THEN** the read succeeds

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

### Requirement: H5AD files from before AnnData 0.7

The reader SHALL open an H5AD file whose tables of cells, features, or maps are arrays of records. Its matrix SHALL be dense as today, or sparse with the attributes `h5sparse_format` and `h5sparse_shape`. The first field of the table of the cells and of the features SHALL be its index.

#### Scenario: The same study in the old layout
- **WHEN** one study is stored in the layout of today, and as arrays of records with a matrix by cell, by gene, and dense
- **THEN** each file gives the same facts, maps, columns, and genes

#### Scenario: A wrong record
- **WHEN** a code is outside of the list of its names, a table has more than one axis or no fields, the shape of the matrix is not the one of the tables, or the matrix has the attributes of two layouts that do not agree
- **THEN** a read that uses it is refused with `unsupported`

### Requirement: The names of the groups of an old file

In a file from before AnnData 0.7, a field of codes with a list `uns/<column>_categories` SHALL be a column of groups with these names. The list can be one text when it has one entry. When this entry of `uns` is no list of names, the reader SHALL leave the column out.

#### Scenario: A column with one group
- **WHEN** `uns/sample_categories` is the text `S1` and not a list
- **THEN** each cell of the column `sample` has the group `S1`

#### Scenario: An entry that is no list
- **WHEN** `uns/sample_categories` is a group of HDF5
- **THEN** the facts do not list `sample`, and its codes are not given as numbers

### Requirement: A list of names that two columns share

In a file from before AnnData 0.7, the tables of the cells and of the features can both have a field of whole numbers with the name of one list in `uns`. The file does not say whose names they are. The reader SHALL leave this column out of both tables.

#### Scenario: One list of names for two columns
- **WHEN** the cells and the features both have a column of codes `cell_type`, and `uns` has one list `cell_type_categories`
- **THEN** the facts do not list `cell_type`, a read of it is `not_found`, and the other columns still work

### Requirement: Names of features that are stored as codes

When a file stores a list of feature names as codes with their categories, in any layout of H5AD, the reader SHALL give and find the names, and never the codes.

#### Scenario: Symbols with a repeat
- **WHEN** the symbols of a file are codes with a list of categories beside the columns, and two features have the symbol `TWIN`
- **THEN** a search for `twin` gives the IDs of the two features, and a read of another gene by its symbol gives its numbers

### Requirement: An answer over groups of cells

The read `aggregate` SHALL give, for each group of a column, the count of the cells that pass each filter. For each asked column of values and each asked feature, it SHALL give the count of the cells with a number, the sum of the numbers, and the count of the numbers above 0. An answer in one part SHALL also give the smallest number, the median, and the largest one. It SHALL go over all cells of the file, and it SHALL NOT use the sample.

#### Scenario: Genes by cell type
- **WHEN** a client asks for two genes by the column of the cell types
- **THEN** each group has its count, and the count, the sum, and the count above 0 of each gene are equal to the ones that AnnData gives

#### Scenario: More cells than the limit of a page
- **WHEN** a file has 1,220,178 cells and a client asks for the count of each group
- **THEN** the counts add up to 1,220,178

#### Scenario: A cell with no number
- **WHEN** a column has no number for some cells
- **THEN** these cells are in the count of the group, and not in the count of the column

### Requirement: The groups of an answer

With no column of groups, the answer SHALL have one group. The cells with no group SHALL be a group with the name null. A group with no cell SHALL NOT be in the answer. A name of a column SHALL win over a feature with the same name.

#### Scenario: Cells with no type
- **WHEN** some cells have no cell type and a client asks for the count of each type
- **THEN** the answer has a group with the name null and the count of these cells

#### Scenario: No column of groups
- **WHEN** a client asks with no column of groups
- **THEN** the answer has one group with all cells that pass

### Requirement: The filters of a view of cells

`aggregate` SHALL take the filters of a view of cells: a region of a map, a box or a free shape on two columns or features, a set, a range, a condition of a number or of a text, and blank. It SHALL keep the same cells as the page keeps for the same filters. A cell with no value SHALL pass only `blank`, and `exclude` SHALL take out the cells that pass. A filter that the reader does not know, and a condition that does not fit the kind of its column, SHALL be refused with `bad_request`.

#### Scenario: A gate on two columns
- **GIVEN** a box or a free shape on two columns or features, with a linear axis or a logarithm
- **WHEN** a client asks how many cells are in it
- **THEN** the answer counts the cells that the same shape of a table keeps, and a cell with a missing number is in no shape

#### Scenario: A stored number of 32 bits
- **WHEN** a file stores 0.1 with 32 bits, and a filter asks for the numbers equal to 0.1
- **THEN** no cell passes, as on the page

#### Scenario: A wrong filter beside one that keeps no cell
- **WHEN** one filter keeps no cell, and another one asks a gene for a text
- **THEN** the answer is `bad_request`

#### Scenario: The circled cells
- **WHEN** the filter is a free shape on a map
- **THEN** the answer counts each cell of the file inside of the shape, and no other one

#### Scenario: The cells outside of a set
- **WHEN** a filter excludes one cell type
- **THEN** the cells with no cell type stay

#### Scenario: A filter that the reader does not know
- **WHEN** a client sends a filter of another kind
- **THEN** the answer is `bad_request`, and no count without the filter

### Requirement: The parts of an answer over groups

Each answer SHALL name the count of its parts. The counts and the sums of all parts together SHALL be equal to the ones of the whole file. All parts of one question on one version of a file SHALL name the same count of parts. A question that needs more than 16 parts SHALL be refused with `too-large`.

#### Scenario: Genes that the file stores apart
- **GIVEN** a file where one gene fits into one read, and five genes do not
- **WHEN** a client asks for five genes
- **THEN** the answer has more parts, and no `too-large`

#### Scenario: A gene of a large file
- **WHEN** a question on a gene has 9 parts, and a client adds the counts and the sums of all of them
- **THEN** the result is the one of all cells, with no cell missing or doubled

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
