# data-reader-cells Delta

## ADDED Requirements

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
