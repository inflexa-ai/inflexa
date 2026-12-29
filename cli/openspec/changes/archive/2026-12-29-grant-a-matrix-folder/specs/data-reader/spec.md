# data-reader Delta

## RENAMED Requirements

- FROM: `### Requirement: A client gets a grant for one file`
- TO: `### Requirement: A client gets a grant for one file or one 10x matrix`

## MODIFIED Requirements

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
