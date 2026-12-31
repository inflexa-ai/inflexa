## MODIFIED Requirements

### Requirement: The files of a script reach provenance

Each file tool MUST give the files that it read or wrote, with the hash of the exact bytes, as the call record of its nested call. A read MUST also have the version and the size of the file. The hash of a read of a file of the project MUST be `version:` with the version of the read bytes, as a download and a step name the file. `run_script` MUST collect these records into its own call record. Its fold MUST emit one `run-script` session event with the saved script, the reads, the writes, the tools, and `ok`. A script that read and wrote no file MUST emit nothing. The fold of `run_script` MUST also give the record of each nested call to the fold of its tool, in the order of the calls.

A nested call can meet an outage of the host (`HostOutage`). Then `run_script` MUST fail with the outage, also when the script catches the error of the call. Before that, it MUST give its file card and its call record for the calls that completed, with `ok: false`. A part or a card that does not reach the stream MUST NOT replace the outage. The error that the script catches MUST NOT hold the reason of the host.

#### Scenario: A derived file chains to the table that it came from

- **WHEN** a script reads `runs/r1/s1/output/de.csv` and writes `top.csv`, and the call record folds
- **THEN** the provenance of the embedder receives one `run-script` event with the script, the read of `de.csv`, and the write of `top.csv`

#### Scenario: A script reads a file of the project
- **GIVEN** the file `/project/src1/raw/counts.csv` with the version `v7`
- **WHEN** a script reads it
- **THEN** the call record names the read by its `/project/...` path with the hash `version:v7`

#### Scenario: A script meets an outage after a write

- **GIVEN** a script that writes `top.csv`, and then calls a tool that throws `HostOutage`
- **WHEN** the script ends
- **THEN** the card names `top.csv`, and the embedder receives one `run-script` event with the write and `ok: false`
- **AND** the work pauses with the cause `outage`
