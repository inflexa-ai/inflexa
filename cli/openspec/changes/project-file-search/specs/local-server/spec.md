## ADDED Requirements

### Requirement: The server searches the files of a project

`GET /api/v1/projects/:projectId/files/search` takes the id or the name of a project, as the other routes of a project. It MUST search the files that the local person can read in the project: the files of its analyses and of its Local files. It MUST use `searchReadableFiles` of the harness with the scope of the project. The query values are:

- `q`: the text, 1 to 500 characters after the trim.
- `by`: `words`, required.
- `limit`: 50 when it is absent or is no whole number. A value outside 1 to 50 MUST give the nearest limit.
- `cursor`: the `nextCursor` of the page before.

The answer MUST be `{hits, unread, nextCursor}`. `unread` MUST hold each index root of the project whose files the search did not have, with the reason `not_indexed`, `indexing`, or `failed`, also when there is no hit.

The server MUST make no model call.

#### Scenario: A search by words

- **GIVEN** an output `counts.csv` of an analysis of the project
- **WHEN** a client searches for `counts` with `by=words`
- **THEN** the hit has the owner with the name of the analysis, the entry, and a `why` that marks the word

#### Scenario: The next page

- **GIVEN** more matches by words than `limit`
- **WHEN** a client sends `nextCursor` as `cursor`
- **THEN** the answer gives the matches after the first page

#### Scenario: An index root that was not indexed

- **GIVEN** a project whose Local files have no index
- **WHEN** a client searches and nothing matches
- **THEN** `hits` is empty, and `unread` names the index root with the reason `not_indexed`

### Requirement: A hit of the search gives the path of its file

Each hit MUST have `path`, the absolute path that `GET /api/v1/fs/read` takes, or `null`. For a file of an analysis it is the workspace folder of that analysis, at the last place that the server knows, with the entry. For a file of the Local files it is the file of the person, and it MUST NOT be a staged copy. The server MUST NOT read the disk to make sure that the file exists.

`path` MUST be `null` for a group, for a dimension, for a file whose item left the project, and for an analysis that has no known folder. Such a hit MUST stay in the answer.

#### Scenario: A file in a folder of the Local files

- **GIVEN** the folder `/data/study` in the Local files, with the file `raw/counts.csv`
- **WHEN** a search finds that file
- **THEN** its `path` is `/data/study/raw/counts.csv`

#### Scenario: An output

- **GIVEN** an output `runs/r1/de/output/de.csv` of an analysis with the workspace folder `<W>`
- **WHEN** a search finds that output
- **THEN** its `path` is `<W>/runs/r1/de/output/de.csv`

#### Scenario: An item that left the project

- **GIVEN** a file of an item that the person removed after the last index
- **WHEN** a search finds that file
- **THEN** the hit is in the answer, and its `path` is `null`

#### Scenario: A group

- **WHEN** a search finds a group of files
- **THEN** its `path` is `null`, and `facts` gives its name and its count of files

### Requirement: The search of a project refuses with a named error

The route MUST answer:

- 404 `not_found` when no project has the id or the name
- 400 `validation_error` for a `q` that is absent, empty after the trim, or longer than 500 characters, a `q` with more than 16 words, an unknown or absent `by`, and a cursor that is not valid
- 503 `unavailable` with the phase of the boot while the runtime is not ready
- 500 `internal_error` for a failed read, and for a project with more analyses than the harness searches

#### Scenario: A text that is not correct

- **WHEN** a client sends an empty `q`, a `q` of 501 characters, or a `q` with 17 words
- **THEN** the server answers 400 `validation_error`

#### Scenario: An unknown project

- **WHEN** a client searches a project that does not exist
- **THEN** the server answers 404 `not_found`
