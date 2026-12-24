# data-reader

## MODIFIED Requirements

### Requirement: The answer tells why the reader does not run

When the reader cannot run, a grant SHALL get 404 `reader_unavailable` with `details.reason` and a message for the person. The reason is `no_engine`, `engine_stopped`, `no_image`, or `start_failed`. While a start takes longer than 5 seconds, a grant SHALL get 503 `reader_starting` with `Retry-After`. Its `details.reason` SHALL be `download` while the image downloads, and `start` for the rest of the start. During a download, `details.bytes` SHALL be the size of the whole download when the registry tells it, and SHALL be absent when not. The read of the size SHALL NOT hold up or fail the download. The next grant SHALL try again.

#### Scenario: No container engine

- **WHEN** no container engine is installed or selected
- **THEN** the answer is 404 `reader_unavailable` with the reason `no_engine`

#### Scenario: A stopped engine

- **GIVEN** an engine that does not answer
- **WHEN** a client asks for a grant, the person starts the engine, and the client asks again
- **THEN** the first answer has the reason `engine_stopped`, and the second one is a grant

#### Scenario: A build with no image

- **WHEN** a release build that names no image of the reader gets a request for a grant
- **THEN** the answer is 404 `reader_unavailable` with the reason `no_image`

#### Scenario: A slow start

- **WHEN** the start takes longer than 5 seconds
- **THEN** the answer is 503 `reader_starting` with `Retry-After`, the start goes on, and a later grant succeeds

#### Scenario: A download of the image

- **GIVEN** an engine that does not hold the image, and a registry that tells its size
- **WHEN** a client asks for a grant during the download
- **THEN** the details are the reason `download` and the size in bytes, and after the download the reason is `start` with no size

#### Scenario: A download with no known size

- **GIVEN** a registry that does not tell the size
- **WHEN** a client asks for a grant during the download
- **THEN** the details are only the reason `download`

#### Scenario: A bad path while the reader cannot run

- **WHEN** no reader can run, and the path names no file
- **THEN** the answer is the error of the path
