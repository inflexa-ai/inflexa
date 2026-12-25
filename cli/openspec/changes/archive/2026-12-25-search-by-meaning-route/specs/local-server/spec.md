## MODIFIED Requirements

### Requirement: The server searches the files of a project

`GET /api/v1/projects/:projectId/files/search` takes the id or the name of a project, as the other routes of a project. It MUST search the files that the local person can read in the project: the files of its analyses and of its Local files. It MUST use `searchReadableFiles` of the harness with the scope of the project. The query values are:

- `q`: the text, 1 to 500 characters after the trim.
- `by`: `words` or `meaning`, required.
- `limit`: 50 when it is absent or is no whole number. A value outside 1 to 50 MUST give the nearest limit.
- `cursor`: the `nextCursor` of the page before, only with `by=words`.

The answer MUST be `{hits, unread, namesOnly, nextCursor}`. `unread` MUST hold each index root of the project whose files the search did not have, with the reason `not_indexed`, `indexing`, or `failed`, also when there is no hit. `namesOnly` MUST hold the id and the name of each index root that the search read by name and path only. The local app protects no index root, thus the list is empty.

With `by=words`, the server MUST make no model call. With `by=meaning`, it MUST make one embedding of the text with the configured embedder, and no other model call. It MUST then give only the hits that no word of the text found, at most `limit`, thus `why` is empty and `nextCursor` is `null`. The search MUST get the lowest similarity of the embedder, or no value when the embedder has none.

#### Scenario: A search by words

- **GIVEN** an output `counts.csv` of an analysis of the project
- **WHEN** a client searches for `counts` with `by=words`
- **THEN** the hit has the owner with the name of the analysis, the entry, and a `why` that marks the word
- **AND** the server makes no embedding

#### Scenario: The next page

- **GIVEN** more matches by words than `limit`
- **WHEN** a client sends `nextCursor` as `cursor`
- **THEN** the answer gives the matches after the first page

#### Scenario: A search by meaning

- **GIVEN** a file whose note is near the text, and a file whose name holds a word of the text
- **WHEN** a client searches with `by=meaning`
- **THEN** the answer holds only the first file, with an empty `why`, and `nextCursor` is `null`
- **AND** the server makes one embedding

#### Scenario: An index root that was not indexed

- **GIVEN** a project whose Local files have no index
- **WHEN** a client searches and nothing matches
- **THEN** `hits` is empty, and `unread` names the index root with the reason `not_indexed`

#### Scenario: An index root that was read by name only

- **GIVEN** a search that names an index root in `namesOnly`
- **WHEN** a client searches
- **THEN** the answer has the id and the name of the index root in `namesOnly`

### Requirement: The search of a project refuses with a named error

The route MUST answer:

- 404 `not_found` when no project has the id or the name
- 400 `validation_error` for a `q` that is absent, empty after the trim, or longer than 500 characters, a `q` with more than 16 words, an unknown or absent `by`, a cursor that is not valid, and a cursor with `by=meaning`
- 503 `unavailable` with the phase of the boot while the runtime is not ready
- 503 `embedding_unavailable` for `by=meaning` when the embedding fails, gives no vector, or does not come in 20 s. The server MUST NOT give the hits by words in its place
- 500 `internal_error` for a failed read, and for a project with more analyses than the harness searches

#### Scenario: A text that is not correct

- **WHEN** a client sends an empty `q`, a `q` of 501 characters, or a `q` with 17 words
- **THEN** the server answers 400 `validation_error`

#### Scenario: An unknown project

- **WHEN** a client searches a project that does not exist
- **THEN** the server answers 404 `not_found`

#### Scenario: The embedding fails

- **GIVEN** an embedder that gives an error, no vector, or no answer in 20 s
- **WHEN** a client searches with `by=meaning`
- **THEN** the server answers 503 `embedding_unavailable`
- **AND** the same search with `by=words` gives its hits

#### Scenario: A cursor with a search by meaning

- **WHEN** a client sends a `cursor` with `by=meaning`
- **THEN** the server answers 400 `validation_error`, and it makes no embedding
