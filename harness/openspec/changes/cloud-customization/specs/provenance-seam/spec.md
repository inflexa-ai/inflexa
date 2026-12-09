# Spec Delta

## ADDED Requirements

### Requirement: A clone emits one event

The harness MUST emit one `clone-repository` session event for each clone that wrote its files. The event MUST carry the analysis id, the thread id when the scope holds one, and the invocation id of the call. It MUST carry the host, the repository, the commit SHA, and the directory. It MUST carry each file with its analysis-relative path, its hash, and its size. A refused clone MUST emit nothing.

#### Scenario: A clone of two files

- **WHEN** a clone of `acme/pipelines` at `0a1b2c`, directory `rnaseq`, writes two files, and the member is bound
- **THEN** the member receives one `clone-repository` event with the repository, the SHA, the directory, and the two files with their hashes

#### Scenario: A refused clone

- **WHEN** a clone is refused for its size
- **THEN** the member receives no event

#### Scenario: A replay of the clone

- **WHEN** the step of the clone runs again after a crash
- **THEN** the member receives an event with the same invocation id and the same files
