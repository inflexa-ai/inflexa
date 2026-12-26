## RENAMED Requirements

- FROM: `### Requirement: An input that nothing names loses its edge`
- TO: `### Requirement: An input of the own analysis that nothing names loses its edge`

## MODIFIED Requirements

### Requirement: An input of the own analysis that nothing names loses its edge

An input of the own analysis that is not on the disk and that the host does not hold SHALL lose its edge. A failure or a refusal of the host SHALL drop the edge with a warning and the reason `unread`, and SHALL NOT fail the step. A file whose version changes before the read of its bytes SHALL lose its edge the same way, because nothing says that the step read the new bytes.

#### Scenario: A deleted file has no edge

- **GIVEN** an output of an earlier run that a person deleted, whose item is still there
- **WHEN** a capture layer reports an open of its path, and the reconcile runs
- **THEN** the input is dropped with the reason `missing`

#### Scenario: The host does not answer

- **GIVEN** an input that is not on the disk, and a host whose listing fails
- **WHEN** the reconcile runs
- **THEN** the input is dropped with a warning and the reason `unread`, and the step does not fail

#### Scenario: A file that changes before the read of its bytes

- **GIVEN** a stored file that the host lists at one version
- **WHEN** another version is there at the read of its bytes
- **THEN** the input is dropped with a warning

## ADDED Requirements

### Requirement: Each read of a project file is recorded

A read of a file of the project, or of another analysis, that the read view of the step holds SHALL keep its edge. When no version names the bytes, the hash SHALL be `unknown:{runId}/{stepId}`, with a size only when the host gives it, and a warning SHALL name the path. A hash that a read tool gave SHALL stay in place of `unknown:`. Only a folder, and a path that the host does not hold and that no item and no download names, SHALL lose the edge, with a count in the log.

#### Scenario: A file that is gone, and a path that was never there

- **GIVEN** a read of a file with an item that a person deleted, a read of a path with no item that the host does not hold, and a read of a folder
- **WHEN** the reconcile runs
- **THEN** the first input has its path and the hash `unknown:{runId}/{stepId}`
- **AND** the two others are dropped with the reasons `project-absent` and `project-directory`

#### Scenario: A read tool that named the version before the file changed

- **GIVEN** a tool of the step that read a file whole at the version `v1`, and an upload that replaced the file after it
- **WHEN** the reconcile runs
- **THEN** the input has the hash `version:v1`

#### Scenario: A read tool that named the version before a long upload replaced it

- **GIVEN** a tool of the step that read a file with no item whole at the version `v1`, and the version `v2` at the host, whose time is before the start of the step
- **WHEN** the reconcile runs
- **THEN** the input has the hash `version:v1`

#### Scenario: An output of another analysis with no item from before the start

- **GIVEN** two files of another analysis that only the storage of the host holds, one stored before the start of the step and one after it, and no item for them
- **WHEN** the reconcile runs
- **THEN** each input has its path, its size, and the hash `unknown:{runId}/{stepId}`

### Requirement: The host names the version of a file that no listing saw

A listing sees an upload only after some minutes. For a project file with no download, no version of a read tool, and no item from before the start of the step, the reconcile SHALL take the version of the host now, when `changedAt` of the file is more than 2 seconds before the start. A path that had another version before the start SHALL NOT take it. The reconcile SHALL ask for all read paths in one call, and SHALL read no byte of a file.

#### Scenario: An upload that a run uses at once

- **GIVEN** a file that came to its path one minute before the start of the step, and that has no item
- **WHEN** a step that read it reconciles
- **THEN** the input has the hash `version:` with the version of the host, and the size of the host

#### Scenario: An upload that a listing sees during the step

- **GIVEN** the same file, and a listing that writes its item after the start of the step
- **WHEN** the reconcile runs
- **THEN** the input has the same hash

#### Scenario: A file that changed after the start of the step

- **GIVEN** a file that came to its path after the start of the step, or less than 2 seconds before it
- **WHEN** the reconcile runs
- **THEN** the input has the hash `unknown:{runId}/{stepId}`

#### Scenario: A long upload that replaced a file during the step

- **GIVEN** a file with an item of the version `v1` from before the start, and the version `v2` at the host, whose time is the start of its upload, before the start of the step
- **WHEN** the reconcile runs
- **THEN** the input has the hash `unknown:{runId}/{stepId}`, also when a listing wrote `v2` into the item during the step

### Requirement: The host never holds the end of a step

The reconcile SHALL wait at most 60 seconds for the host to find the read files. After it, and after a failure of the host, it SHALL record each project file that has no version from its item, and SHALL write one log line for the host.

#### Scenario: A host that is too slow

- **GIVEN** a host whose listing gives no answer in the limit
- **WHEN** the reconcile runs
- **THEN** the step ends, the input has the hash `unknown:{runId}/{stepId}` and no size, and the log names the listing

#### Scenario: A host that does not answer

- **GIVEN** a host whose listing fails, a read of a file with an item, and a read of a file with no item
- **WHEN** the reconcile runs
- **THEN** each input has the hash `unknown:{runId}/{stepId}` and no size
