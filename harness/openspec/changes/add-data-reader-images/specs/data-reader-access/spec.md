# data-reader-access Specification

## MODIFIED Requirements

### Requirement: Each read leaves one log line

The reader SHALL write one JSON line for each read with: the kind of the read, the format, the layout of the matrix or of the pixels, the counts of cells, the bytes and requests to the storage, the bytes of the answer, the time in the storage, in the decoder, and in total, the memory, and the result with its reason. The line SHALL hold no address, grant, file name, column name, feature name, or name of an image or a channel.

#### Scenario: A gene that is refused
- **WHEN** a read of a gene is refused with `too-large`
- **THEN** its line has the layout of the matrix, the bytes that the read needed, and the reason

#### Scenario: A tile that the reader made
- **WHEN** a read asks for a tile of a level that the file does not have
- **THEN** its line says that the reader made the pixels, and holds no name from the file
