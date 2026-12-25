## MODIFIED Requirements

### Requirement: The search of a project refuses with a named error

The route MUST answer:

- 404 `not_found` when no project has the id or the name
- 400 `validation_error` for a `q` that is absent, empty after the trim, or longer than 500 characters, a `q` with more than 16 words, an unknown or absent `by`, a cursor that is not valid, and a cursor with `by=meaning`
- 503 `unavailable` with the phase of the boot while the runtime is not ready
- 503 `embedding_unavailable` for `by=meaning` when the embedding fails, gives no vector, or does not come in 20 s. At the end of the 20 s, the server MUST end the request of the embedding. The server MUST NOT give the hits by words in its place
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

#### Scenario: The embedding is too slow

- **WHEN** a client searches with `by=meaning`, and the embedding does not come in 20 s
- **THEN** the server ends the request of the embedding and answers 503 `embedding_unavailable`

#### Scenario: A cursor with a search by meaning

- **WHEN** a client sends a `cursor` with `by=meaning`
- **THEN** the server answers 400 `validation_error`, and it makes no embedding
