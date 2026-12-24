# data-reader-cells Delta

## MODIFIED Requirements

### Requirement: One feature

The reader SHALL give the number of each shown cell for a feature that it finds by its ID or by its symbol, for a matrix stored by cell, by feature, or dense. A feature that the file does not have SHALL give 404 `not_found`. When a read of the feature needs more than the bound of one read, the facts SHALL give a count of parts, and the parts together SHALL be equal to the whole. When a chunk of the matrix does not fit into the memory of one read after it is unpacked, the facts SHALL give 0 parts.

#### Scenario: The same gene from both layouts
- **WHEN** two files hold the same numbers, one stored by cell and one by gene
- **THEN** a read of the same gene gives the same numbers from both

#### Scenario: A gene in parts
- **WHEN** the facts give 8 parts, and a client reads each part of a gene
- **THEN** the parts in their order are the number of each shown cell, with no cell missing or doubled

#### Scenario: A matrix that is too large
- **WHEN** a read of one gene needs more than 16 parts
- **THEN** the facts give 0 parts, a read of a gene is refused with `too-large`, and the maps and the columns still work

#### Scenario: A chunk that is too large
- **WHEN** a matrix by cell, by gene, or dense has a chunk of 700 MB unpacked, and the file is small
- **THEN** the facts give 0 parts, a read of a gene is refused with `too-large` before the reader fetches the chunk, and the maps and the columns still work

#### Scenario: A promise of the facts
- **WHEN** the facts give 1 or more parts for a matrix with one chunk of 180 MiB for each array
- **THEN** a read of each part gives the numbers of the gene
