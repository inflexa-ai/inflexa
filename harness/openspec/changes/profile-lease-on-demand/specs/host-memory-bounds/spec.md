## MODIFIED Requirements

### Requirement: A decode of file content runs in a bounded worker

The harness MUST decode untrusted file content in a worker thread with a V8 heap limit, never on the main thread of the host. The decodes are a table (CSV, TSV, JSON, parquet), the list and the entries of a compressed file, the text of a PDF, and the header readout of a DOCX or an XLSX document. A decode that passes the heap limit MUST end only its worker, and its caller MUST get a failure with the kind `out_of_memory`. The host process MUST continue. A new tool that decodes file content MUST use the same workers.

#### Scenario: A decode past the heap limit

- **GIVEN** a table whose decode needs more memory than the heap limit of a decode worker
- **WHEN** a script reads the table under Node
- **THEN** the read fails with an error that names the memory limit
- **AND** the host process continues, and the next call of the script runs

#### Scenario: The main thread gives the bytes with no copy

- **WHEN** a tool decodes a file of 10 MiB
- **THEN** the main thread transfers the bytes to the worker, and the bytes are not copied

## ADDED Requirements

### Requirement: A decode worker has a wall-clock deadline

Each decode task MUST have a wall-clock deadline. A task that does not answer before its deadline MUST end its worker, and its caller MUST get a failure with the kind `timed_out`. The decode slot MUST be free again after the worker exits, and the host process MUST continue. The deadline bounds the time of a decode, and the heap limit does not. Neither bounds the memory of a typed array.

#### Scenario: A decode past its deadline

- **GIVEN** a decode task that does not answer before its deadline
- **WHEN** the deadline passes
- **THEN** the worker ends, and the caller gets the failure `timed_out`
- **AND** the decode slot is free, and the next decode runs
