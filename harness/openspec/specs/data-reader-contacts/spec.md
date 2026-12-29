# data-reader-contacts Specification

## Purpose
The data reader gives a viewer the map of the contacts of a genome in parts: the resolutions and the sequences, and the values of a range of bins.

## Requirements

### Requirement: The facts of a map of contacts

For a COOL or an MCOOL file, the reader SHALL name the viewer `contacts`, and give the resolutions with the smallest bin first, each with the bases of a bin, the count of its bins, and whether it has weights, and the sequences with their lengths. A file whose bins have different sizes, or that has the maps of single cells, SHALL give `unsupported`.

#### Scenario: Many resolutions
- **WHEN** a client asks for the facts of an MCOOL file
- **THEN** the answer has each resolution and each sequence of the file

#### Scenario: One resolution
- **WHEN** a client asks for the facts of a COOL file
- **THEN** the answer has one resolution

#### Scenario: Bins of different sizes
- **WHEN** the bins of a file are the fragments of an enzyme
- **THEN** the answer is 422 `unsupported`

### Requirement: The contacts of a part

A read SHALL name one resolution, a range of bins for the columns, one for the rows, and whether the values have the weights. A bin SHALL have its place in the whole genome. The answer SHALL have each value of the part, also the zeros. For a symmetric map, the reader SHALL give the value of the stored half for the other half.

#### Scenario: A part on the diagonal
- **WHEN** a client asks for the same range of bins for the columns and the rows
- **THEN** the values are symmetric, and each one is the one of the file

#### Scenario: A part between two sequences
- **WHEN** the columns are on one sequence, and the rows are on another one that comes before or after it
- **THEN** the values are the contacts between them

#### Scenario: Weights
- **WHEN** a client asks for balanced values
- **THEN** a value is the count with the weights of both bins, and it is `NaN` for a bin with no weight

#### Scenario: A resolution without weights
- **WHEN** a client asks for balanced values of a resolution that has no weights
- **THEN** the answer is 404 `not_found`

#### Scenario: A map that is not symmetric
- **WHEN** the file says that its map is not symmetric
- **THEN** each half has its own values

### Requirement: The bounds of a map of contacts

An answer SHALL have at most 1,000,000 values. A read that asks for more, or that needs more than 512 MiB of the file, SHALL give `too-large`. A place of a contact outside of the bins SHALL give `unsupported`.

#### Scenario: A part that is too large
- **WHEN** a client asks for 2,000 x 2,000 bins
- **THEN** the answer is 422 `too-large`, and the reader fetches no contact

#### Scenario: A contact outside of the map
- **WHEN** a file has a contact at a bin that does not exist
- **THEN** a read of this part is 422 `unsupported`

### Requirement: The contacts between two places as numbers

A read `pairs` SHALL name a resolution and 1 to 50 parts of the map, each with at most 1,000,000 values. For each part the answer SHALL have the count of the values, the count of the ones with a contact, the sum, and the highest value with its bins. When the file has weights, the answer SHALL also have the mean and the highest value with the weights, over the bins that have one. A contact SHALL count one time, also when both halves of the map have it in the part.

#### Scenario: A part over the diagonal
- **WHEN** a part has the same bins as columns and as rows
- **THEN** the sum is the one of the stored contacts between these bins, and no contact counts two times

#### Scenario: A part that is too large
- **WHEN** a part has more than 1,000,000 values
- **THEN** the answer is 422 `too-large`
