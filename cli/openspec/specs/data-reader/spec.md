# data-reader Specification

## Purpose
Lets the local app show the parts of a large scientific file that a browser cannot read, through a reader container that the local server starts and gives one file at a time.

## Requirements

### Requirement: The first use starts the reader

The local server SHALL start the reader container at the first grant or read, and not before. Each later use SHALL use the same container. A container that ended SHALL start again at the next use. A start SHALL replace a container of an earlier server.

#### Scenario: No use

- **WHEN** a server starts and stops, and no client asks for a grant
- **THEN** the server starts no reader container

#### Scenario: Two grants at the same time

- **WHEN** two clients ask for a grant before the reader runs
- **THEN** one container starts, and each client gets a grant

#### Scenario: A container that ended

- **GIVEN** a grant, and a container that ended after it
- **WHEN** the client reads two times with this grant
- **THEN** the first read gets 503 `busy` with `Retry-After`, the next use starts a container, and a later read with the same grant succeeds

### Requirement: The reader ends with the server

A stop of the local server SHALL remove the reader container, also a container whose start is in progress. The start of a server SHALL remove a container that a killed server left.

#### Scenario: A stop

- **GIVEN** a reader that runs
- **WHEN** the server stops
- **THEN** the container is removed, and the listener of the files is closed

#### Scenario: A stop during a start

- **GIVEN** a start of the reader in progress
- **WHEN** the server stops
- **THEN** no reader container stays

### Requirement: The reader has no right on the machine

The container SHALL have a read-only root, `/tmp` in memory only, no capability, no new privileges, no mount of a host path, and a memory limit of at most 4 GiB. Its port SHALL be reachable only on a loopback address of the machine. The server SHALL require the lock of the decoders, thus no reader runs on an engine that refuses it.

#### Scenario: An engine that refuses the lock

- **GIVEN** a container engine that refuses the system call filter of the decoders
- **WHEN** a page needs the reader
- **THEN** the reader does not start, and no file is read without the lock

#### Scenario: An address of the local network

- **GIVEN** a reader that runs
- **WHEN** a client connects to the port of the reader on an address of the machine that is not a loopback address
- **THEN** the connection is refused

### Requirement: A client gets a grant for one file or one 10x matrix

`POST /api/v1/reader/grants` SHALL take `{ path, analysisId?, within?, versionTag? }` and answer `{ readerUrl, grant, versionTag, expiresAt }`. The grant SHALL obey the contract of the data reader, name this file only, and end after 300 seconds. For the folder of a 10x matrix, the grant SHALL name its three files and no other one, the matrix first, then the cells, then the features. A folder is one when it holds exactly one `matrix.mtx`, one `barcodes.tsv`, and one `features.tsv` or `genes.tsv`, each also as `.gz`. Each of the three files SHALL pass the rules of a file on its own, and `versionTag` SHALL be another one when any of them changes. The server SHALL resolve `within` one time for each request, and a refused request SHALL leave no file open. `readerUrl` SHALL be the path `/api/v1/reader/read`. The path, `analysisId`, and `within` SHALL have the rules and the errors of `GET /api/v1/fs/read`.

#### Scenario: A file

- **WHEN** a client asks for a grant for an existing file
- **THEN** the reader reads the bytes of this file with the grant, and `versionTag` is the `ETag` that `GET /api/v1/fs/read` gives for the file

#### Scenario: A link that leads outside the project

- **GIVEN** a link of an agent in an analysis that leads outside the project
- **WHEN** a client asks for a grant with the link and the `analysisId`
- **THEN** the answer is 403 `forbidden` with `details.code` `outside_project`

#### Scenario: A path outside of the folder

- **WHEN** `within` names a folder that does not hold the path
- **THEN** the answer is 403 `forbidden`

#### Scenario: Another version

- **WHEN** `versionTag` is not the version of the file on the disk
- **THEN** the answer is 409 `conflict`

#### Scenario: The folder of a 10x matrix

- **GIVEN** a folder with `matrix.mtx`, `barcodes.tsv.gz`, `genes.tsv`, and other files
- **WHEN** a client asks for a grant for the folder
- **THEN** the grant names the three files in this order, and no other file of the folder

#### Scenario: Another version of a 10x matrix

- **GIVEN** the `versionTag` of a grant for a 10x folder
- **WHEN** one of its three files changes, and the client asks again with this `versionTag`
- **THEN** the answer is 409 `conflict`

#### Scenario: A 10x matrix that lost a file

- **GIVEN** the `versionTag` of a grant for a 10x folder
- **WHEN** one of its three files is removed, and the client asks again
- **THEN** the answer with this `versionTag` is 409 `conflict`, and the answer with no `versionTag` is 400 `validation_error`

#### Scenario: A folder that another one replaces

- **WHEN** a script puts another 10x folder at the path while the server opens the files
- **THEN** the answer is 403 `forbidden`, and no grant has files of both folders

#### Scenario: A file of a 10x matrix that leads outside

- **GIVEN** a 10x folder in an analysis, and one of its three files is a link that leads outside the project
- **WHEN** a client asks for a grant for the folder with the `analysisId`
- **THEN** the answer is 403 `forbidden` with `details.code` `outside_project`

#### Scenario: A folder

- **WHEN** the path names a folder that lacks one of the three files, or that has one of them two times
- **THEN** the answer is 400 `validation_error`

### Requirement: The reader gets only the bytes of the granted file

The server SHALL open each file when it makes the grant, and SHALL give the byte ranges of the file to the reader at an address that nobody can guess. The address SHALL end soon after the grant. The listener of the files SHALL serve nothing else than these files and the public key of the grants.

#### Scenario: A file that is replaced after the grant

- **GIVEN** a grant for a file
- **WHEN** a script replaces the path with a link to another file, and the client reads
- **THEN** the reader gets the bytes of the granted file, and no byte of the other file

#### Scenario: A file that changed

- **GIVEN** a grant for a file
- **WHEN** the content of the file changes, and the client reads
- **THEN** the listener answers 412, and the reader gives `file_changed`

#### Scenario: The end of a grant

- **WHEN** the grant ended
- **THEN** the address of the file answers 404, and the server holds the file open no longer

#### Scenario: More than 64 open files

- **GIVEN** 63 open files of grants that did not end
- **WHEN** a client asks for a grant for a 10x folder
- **THEN** the client gets it, the server closes the two oldest files, and a read with their grants gives `file_changed`

#### Scenario: Another path of the listener

- **WHEN** a request to the listener names a path of the API, or an address of no grant
- **THEN** the answer is 404

### Requirement: The page reads through the local server

`POST /api/v1/reader/read` SHALL pass the body to the reader and its answer back, with the status, the `Content-Type`, the `Content-Length`, and the `Retry-After` of the reader. An answer that ends early SHALL end early for the client too. The end of the request of the client SHALL end the read.

#### Scenario: A read

- **WHEN** a client sends a read with a grant
- **THEN** the client gets the status and the bytes of the reader

#### Scenario: A refusal of the reader

- **WHEN** the reader answers 422 `unsupported`
- **THEN** the client gets 422 and the same body

#### Scenario: A read while the reader starts

- **WHEN** the start of a reader takes longer than 5 seconds, and a client reads
- **THEN** the answer is 503 `busy` with `Retry-After`

#### Scenario: A read when the reader cannot run

- **WHEN** a client reads, and the reader cannot run
- **THEN** the answer is 404 `reader_unavailable`, the same as for a grant

#### Scenario: No credential

- **WHEN** a request to a route of the reader has no token and no session cookie
- **THEN** the answer is 401

### Requirement: The answer tells why the reader does not run

When the reader cannot run, a grant SHALL get 404 `reader_unavailable` with `details.reason` and a message for the person. The reason is `no_engine`, `engine_stopped`, or `start_failed`. While a start takes longer than 5 seconds, a grant SHALL get 503 `reader_starting` with `Retry-After`. Its `details.reason` SHALL be `download` while the image downloads, and `start` for the rest of the start. During a download, `details.bytes` SHALL be the size of the whole download when the registry tells it, and SHALL be absent when not. The read of the size SHALL NOT hold up or fail the download. The next grant SHALL try again.

A download SHALL end when no client asked for the reader for 90 seconds, thus a person stops it with the close of the file. The limit is longer than one minute, because a browser runs the timers of a hidden page one time each minute. A later request SHALL start the download again.

#### Scenario: No container engine

- **WHEN** no container engine is installed or selected
- **THEN** the answer is 404 `reader_unavailable` with the reason `no_engine`

#### Scenario: A stopped engine

- **GIVEN** an engine that does not answer
- **WHEN** a client asks for a grant, the person starts the engine, and the client asks again
- **THEN** the first answer has the reason `engine_stopped`, and the second one is a grant

#### Scenario: The image of a release build

- **WHEN** a release build starts the reader
- **THEN** it takes the public image that the build names by its tag and its digest, and no variable changes that

#### Scenario: A slow start

- **WHEN** the start takes longer than 5 seconds
- **THEN** the answer is 503 `reader_starting` with `Retry-After`, the start goes on, and a later grant succeeds

#### Scenario: A download of the image

- **GIVEN** an engine that does not hold the image, and a registry that tells its size
- **WHEN** a client asks for a grant during the download
- **THEN** the details are the reason `download` and the size in bytes, and after the download the reason is `start` with no size

#### Scenario: A page that closed

- **GIVEN** a download of the image, and no client that asks for the reader any more
- **WHEN** 90 seconds pass
- **THEN** the download ends, and the next request starts it again after that end

#### Scenario: Two pages

- **GIVEN** two pages that wait for the same download
- **WHEN** one page closes
- **THEN** the download goes on

#### Scenario: A hidden page

- **WHEN** the page that waits is in a hidden tab, and it asks one time each minute
- **THEN** the download goes on

#### Scenario: A download with no known size

- **GIVEN** a registry that does not tell the size
- **WHEN** a client asks for a grant during the download
- **THEN** the details are only the reason `download`

#### Scenario: A bad path while the reader cannot run

- **WHEN** no reader can run, and the path names no file
- **THEN** the answer is the error of the path

### Requirement: The reader answers the questions of an agent

The local server SHALL give the harness the port to the data reader. A question SHALL name one or more files, each with a root, a path below it, and a version. The server SHALL open each path with the confinement of the harness, and SHALL ask the reader only when each open file has its version. After the answer, each open file SHALL still have it, else the agent SHALL get `changed`. The reader SHALL get one grant with the files in the order of the question. The first question SHALL start the reader, as the first grant does.

#### Scenario: A question about a file

- **WHEN** an agent asks about a file of its analysis at the version of now
- **THEN** the reader reads this file and the agent gets its answer

#### Scenario: A question about more files

- **WHEN** a question names a scan of 70 slices and a mask, and one slice changed
- **THEN** the agent gets `changed`, and with no change the reader gets all files in their order

#### Scenario: Two questions about a series
- **WHEN** two questions with more than 8 files each come at the same time
- **THEN** the second one opens its files after the end of the first one, and a question with fewer files does not wait

#### Scenario: A file that changed

- **WHEN** the file has another version than the question
- **THEN** the agent gets `changed`, and the reader gets no question

#### Scenario: A file that cannot be read

- **WHEN** the disk fails at the open of the file
- **THEN** the agent gets `unavailable` with no path of the machine, and the log has the cause

#### Scenario: A link out of the folder

- **WHEN** the path is a link that leads out of the root
- **THEN** the agent gets `out_of_scope`, and the reader gets no question

#### Scenario: No reader

- **WHEN** no container engine is installed
- **THEN** the agent gets the message that the person gets

### Requirement: A question of an agent takes no file of a page

The grant of a question SHALL end when the answer arrives or the question fails. It SHALL take no place of the 64 files of the pages.

#### Scenario: Many questions beside the files of a page

- **GIVEN** 64 grants of a page that did not end
- **WHEN** an agent asks 10 questions
- **THEN** a read with the oldest grant of the page succeeds

### Requirement: The pinned reader answers aggregate questions and omits the slide label

The pinned reader MUST answer aggregate questions about a supported table. The preview of a slide MUST exclude the label image.

#### Scenario: An aggregate question gives a sum for each group

- **GIVEN** a table with a group column and a numeric column
- **WHEN** an agent asks the pinned reader to sum the numeric column for each group
- **THEN** the reader returns the sum for each group

#### Scenario: A slide has a label image

- **GIVEN** a slide that contains a label image
- **WHEN** the pinned reader gives the slide preview
- **THEN** the preview excludes the label image
