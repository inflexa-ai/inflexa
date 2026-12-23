# data-reader-cells Specification

## Purpose

The data reader gives a viewer the parts of a large file of cells that it draws, as bounded typed arrays, from a place near the data.

## Requirements

### Requirement: The facts of a file

For an H5AD, H5MU, Loom, or 10x HDF5 file, the reader SHALL give: the count of the cells, the count that each read gives (`shown`), the count of the features, the maps with the names of their axes, the columns with their kind (`groups` or `values`), and the count of parts of a read of one feature. The facts SHALL NOT include the names of the cells. A map or a column of an H5MU file SHALL name its modality.

#### Scenario: A file of cells with a map
- **WHEN** a client asks for the facts of an H5AD file with a UMAP, three columns of groups, and two columns of numbers
- **THEN** the answer names the map, the five columns with their kinds, and the counts

#### Scenario: A file with no map
- **WHEN** a client asks for the facts of a 10x HDF5 file
- **THEN** the answer has the counts and an empty list of maps

#### Scenario: Both layouts of text
- **WHEN** one H5AD file stores its text as a plain array and another one as values with a mask
- **THEN** both give the same columns and feature names

### Requirement: The reader finds the format

The reader SHALL find the format from the content of the file, and not only from its name. The facts SHALL name the viewer that the file is for.

#### Scenario: A wrong name
- **WHEN** a 10x HDF5 file has the name `cells.h5ad`
- **THEN** the facts are the ones of the 10x HDF5 file, and they name the viewer of cells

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
