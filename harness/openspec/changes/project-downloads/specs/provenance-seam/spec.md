## ADDED Requirements

### Requirement: A download emits one event

The harness MUST emit one `download` session event for each `download` call that completed a file. The event MUST carry the analysis id, the thread id when the scope holds one, the run id and the step id when the agent of a step downloaded, and the invocation id of the call. It MUST carry each completed file that an agent can read, with its canonical `/project/...` path, its hash, its size, and its source: the URL, the accession and the URL, the repository with the commit and the path, or the name and the version of the curated dataset with the URL. A call that completes no file, and a call that only reuses files, MUST emit nothing.

#### Scenario: A copy of two files of a repository

- **WHEN** a call copies the directory `rnaseq` of `acme/pipelines` at `0a1b2c` with two files, and the member is bound
- **THEN** the member receives one `download` event with the two `/project/...` paths, their hashes, and the repository, the commit, and the path of each file

#### Scenario: A refused download

- **WHEN** a call is refused for its size
- **THEN** the member receives no event

## REMOVED Requirements

### Requirement: A clone emits one event

**Reason**: The event `download` replaces `clone-repository`.
**Migration**: Realize `download` in the session emit of the host.
