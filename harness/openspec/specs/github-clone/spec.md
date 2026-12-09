# github-clone Specification

## Purpose
The GitHub clone copies a repository, or one directory of it, at one commit into the analysis tree. The tool runs in the harness process, because the sandbox has no egress.

## Requirements

### Requirement: The github connector gives a clone tool

The `github` connector MUST give the tool `clone_github_repo`, next to `search_github_repos`. The tool MUST take the repository as `<owner>/<repo>`, an optional ref, and an optional directory. Only an agent of a role that a person answers MUST get the tool. A host MUST be able to turn off the tool and keep the search.

#### Scenario: A step agent does not clone

- **GIVEN** an executor that attaches `github`
- **WHEN** its tools are listed
- **THEN** the list holds `search_github_repos` and no `clone_github_repo`

#### Scenario: An org turns off the clone

- **GIVEN** the settings of `github` turn off `clone_github_repo`
- **WHEN** the tools of the chat agent are listed
- **THEN** the list holds `search_github_repos` and no `clone_github_repo`

### Requirement: The clone resolves the ref to a commit and writes under imports

The tool MUST resolve the ref to a commit SHA before the copy. It MUST write the files to `imports/github/<owner>/<repo>@<sha>/`, under the selected directory path. It MUST NOT run a `git` binary, and it MUST read the tarball of the commit as a stream. A second clone of the same commit and directory MUST give the same files.

#### Scenario: A clone of one directory

- **WHEN** the agent clones `acme/pipelines` at `main`, directory `rnaseq`
- **THEN** the files of `rnaseq` at the commit of `main` are under `imports/github/acme/pipelines@<sha>/rnaseq/`, and no other file of the repository is

### Requirement: The clone asks for approval with a grant for the repository

Before the copy, the tool MUST ask for approval. The ask MUST show the repository, the commit SHA, the directory, the file count, and the size. The grant key MUST be `github-clone:<owner>/<repo>` with the grant scope `user`.

#### Scenario: Always covers the same repository in each analysis

- **GIVEN** an `always` answer to a clone of `acme/pipelines` in one analysis
- **WHEN** the same person clones `acme/pipelines` at a different commit in a different analysis
- **THEN** the call runs with no ask

### Requirement: The clone obeys its limits

The tool MUST refuse a selection over its byte limit or over its file-count limit, before it writes a file. It MUST refuse a symlink and a submodule entry. The host MUST be able to set lower limits. A refused clone MUST write no file.

#### Scenario: A selection over the byte limit

- **WHEN** the selected directory holds more bytes than the limit
- **THEN** the tool returns an error that names the size and the limit, and no file is written

#### Scenario: A symlink in the selection

- **WHEN** the selected directory holds a symlink
- **THEN** the tool returns an error that names the symlink, and no file is written

### Requirement: The clone reads private repositories with the github credential

The tool MUST read the `github` credential of the owner catalog when the call runs. With a value, the requests MUST carry it. Without a value, the tool MUST read public repositories only. A refusal of the repository MUST give an error that says that the repository is absent or private.

#### Scenario: A private repository with no credential

- **GIVEN** no value for the `github` credential
- **WHEN** the agent clones a private repository
- **THEN** the tool returns an error that says that the repository is absent or private

### Requirement: Each cloned file reaches the file sync of the host

Each file that the clone writes MUST reach the `syncSessionFile` notice with its bytes, its hash, and the owner `analysis`.

#### Scenario: A clone with a bound file sync

- **GIVEN** a bound `syncSessionFile`
- **WHEN** a clone writes three files
- **THEN** the hook receives the three files, each owned by the analysis
