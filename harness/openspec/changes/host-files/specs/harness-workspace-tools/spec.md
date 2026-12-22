# Spec Delta

## MODIFIED Requirements

### Requirement: Workspace read seam is a construction-time dependency

The harness SHALL expose a workspace filesystem read seam —
`createWorkspaceFilesystem(deps)` returning `{ readFile, list, stat }` over the
analysis workspace tree — injected at the composition root as a construction-time
dependency (see the harness-durable-runtime spec). Its deps SHALL carry the port
`HostFiles` (see the host-files spec) and the port of the read view, and no host path.
It SHALL NOT be retrieved from an ambient context magic
key. A tool that depends on the seam SHALL receive it through a factory closure
(e.g. `createReadFileTool(fs, workingDir?)`) so the dependency is visible in the
factory signature and replaceable with a fake in tests.

Each read SHALL go through `ReadAccess` and then through `HostFiles`. The seam SHALL NOT write provenance and SHALL NOT depend on any
sandbox. Relative paths resolve against the caller-supplied `workingDir`, a canonical
path (`/{analysisId}/...`), the same path that a command of the agent sees; when omitted
they resolve against the analysis root, which is the conversation-agent behaviour. A host
path SHALL NOT be a working directory of a read.

#### Scenario: A tool factory takes the filesystem as a parameter

- **GIVEN** the `createReadFileTool` factory
- **WHEN** the factory is called at the composition root
- **THEN** it accepts an `fs` parameter typed as the workspace filesystem seam,
  and returns a tool whose `execute` closes over that `fs`

#### Scenario: ToolContext does not carry the filesystem

- **GIVEN** the harness `ToolContext` type
- **WHEN** a workspace read tool's `execute` is typed against it
- **THEN** the filesystem is not reachable through `ToolContext` — it is captured
  by the factory closure

#### Scenario: A materialized file is read from the workspace root

- **GIVEN** an analysis whose input file is on the disk of the host, and the realization of `HostFiles` for a disk
- **WHEN** the seam's `readFile` is called with that path
- **THEN** it returns the file content read from under the analysis's resolved
  workspace root without a remote round-trip

#### Scenario: A relative path resolves below the own tree

- **GIVEN** a step whose working directory is `/A/runs/r1/de/work`
- **WHEN** the seam's `readFile` is called with `output/de.csv`
- **THEN** the port gets a read of `runs/r1/de/work/output/de.csv` of the own tree

### Requirement: read_file tool reads workspace files with bounded output

The harness SHALL expose a `read_file` tool over the workspace read seam. Its
input SHALL be a workspace path (relative to the working directory, or absolute
`/{resourceId}/...`). It SHALL return file content as data. A missing path SHALL
be a `not_found` data variant and an out-of-tree path an `out_of_scope` data
variant — not a throw. The result payload SHALL be bounded by a maximum byte
count (default 256 KiB); a read that exceeds the bound SHALL return a `truncated`
data variant carrying the partial content and the total size.

A file that changes at each read SHALL be a `changed` data variant.

Only unexpected failures (a failure of the port) SHALL throw,
so the harness loop's error contract can wrap them as `is_error` results.

#### Scenario: A present file is read back as data

- **GIVEN** a workspace file that exists
- **WHEN** the model invokes `read_file` with that path
- **THEN** the tool result contains the content as an `ok` data variant and is
  not `is_error`

#### Scenario: A missing file is reported as a not-found data variant

- **GIVEN** a path that does not exist
- **WHEN** the model invokes `read_file` with that path
- **THEN** the tool result is a `not_found` data variant and `execute` does not
  throw

#### Scenario: An oversize file returns a truncated variant

- **GIVEN** a workspace file whose size exceeds the `read_file` byte bound
- **WHEN** the model invokes `read_file` with that path
- **THEN** the tool result is a `truncated` data variant carrying the first N
  bytes and the total size

### Requirement: grep tool searches workspace files with bounded results

The harness SHALL expose a `grep` tool over the workspace read seam. It SHALL
accept a pattern and a workspace path (file or directory). It SHALL return
matches as data, including the empty-result case as a data variant rather than a
throw. Both the match count and the per-match payload SHALL be bounded; results
exceeding either bound SHALL carry a truncation marker.

A folder SHALL be searched with each folder below it. A search of a folder SHALL stop at 5,000 files, at 256 MiB of read bytes, or after 30 seconds. The answer
SHALL then hold the matches so far, the limit that stopped it, the count of the searched files, and how to
continue: a narrower path, or a script in a sandbox. When a file of the folder changes at each read, the answer
SHALL also be `incomplete`, and it SHALL name such files.

#### Scenario: A pattern with matches returns match data

- **GIVEN** a workspace file containing the literal pattern `sample_id`
- **WHEN** the model invokes `grep` with that pattern and the file's path
- **THEN** the tool result is a data variant containing one or more matches and
  is not `is_error`

#### Scenario: A pattern with no matches returns an empty-result variant

- **GIVEN** a workspace file containing no occurrence of the pattern
- **WHEN** the model invokes `grep` with that pattern and the file's path
- **THEN** the tool result is an empty-match data variant and `execute` does not
  throw

#### Scenario: A search of a very large folder stops with a clear answer

- **GIVEN** a folder with 20,000 text files and no match
- **WHEN** the model invokes `grep` on that folder
- **THEN** the search stops at 5,000 files
- **AND** the answer names that limit and the 5,000 searched files, and it does not say that there is no match

#### Scenario: A file changes during a search of a folder

- **GIVEN** a folder with a file that a script writes during the search
- **WHEN** the model invokes `grep` on that folder, and no other file has a match
- **THEN** the answer is `incomplete` and names the file, and it does not say that there is no match

### Requirement: The read seam refuses a symlink escape

The read seam MUST refuse a read whose real target escapes the root of its path.
The lexical resolver compares path strings, and a symbolic link can turn an
in-tree string into an out-of-tree target. The seam holds no host path, thus the
realization of `HostFiles` for a disk makes this check on the open descriptor
(see the host-files spec) and answers `refused`. The seam MUST give the
`out_of_scope` data variant for `refused`. This covers `read_file`, `grep`,
`list_files`, and `file_stat`, because each one reads through the port.

A symbolic link at the end of a path MUST NOT be followed by a content read.
The listing of its folder gives the link as an entry with its own size, and
`file_stat` gives that entry, with no fact of the target. A listing of the path
of the link itself gives the entries of the target on Linux, when the real
target is a directory inside the tree. On macOS it gives `out_of_scope`.

A symbolic link in a parent segment of the path, with a real target inside
the tree, stays readable. A symbolic link with a target that does not exist
MUST map to the `not_found` data variant, the same as an absent path. Each
refusal MUST be a data variant — never a throw.

#### Scenario: A symlink that escapes the tree is out_of_scope

- **GIVEN** a symbolic link in the writable step directory that points to a
  file outside the analysis tree
- **WHEN** the model invokes `read_file` with the path of that link
- **THEN** the result is an `out_of_scope` data variant, and no out-of-tree
  content reaches the model

#### Scenario: grep does not read through an escaping symlink

- **GIVEN** the same escaping link inside a directory
- **WHEN** the model invokes `grep` over that directory
- **THEN** no match from the target of the link appears in the result

#### Scenario: An in-tree symlink stays readable

- **GIVEN** a path with a parent segment that is a symbolic link to a
  directory inside the analysis tree
- **WHEN** the model invokes `read_file` with that path
- **THEN** the read succeeds, because the real target stays under the
  workspace root

#### Scenario: A dangling symlink is the absent-path outcome

- **GIVEN** a symbolic link with a target that does not exist
- **WHEN** the model invokes `read_file` with the path of that link
- **THEN** the result is a `not_found` data variant, the same as a path that
  is not there

## ADDED Requirements

### Requirement: list_files gives a bounded listing

`list_files` SHALL give at most 1,000 entries, sorted by name. When the folder holds more, the answer SHALL hold a cursor and SHALL say that the same call with that cursor gives the next entries. `/project` SHALL give each index root of the view, also one that holds no file.

#### Scenario: A folder with more entries than one answer

- **GIVEN** a folder with 2,500 files
- **WHEN** an agent lists it, then calls the tool again with the cursor of each answer
- **THEN** the three answers give each file one time, and the last answer has no cursor

## REMOVED Requirements

### Requirement: The read seam accepts an optional embedder-supplied presigned fallback

**Reason**: The port `HostFiles` reads ranges of a file at each place, thus no second way for a file that is not on the disk stays.
**Migration**: An embedder implements `HostFiles` (see the host-files spec) and removes its fallback.
