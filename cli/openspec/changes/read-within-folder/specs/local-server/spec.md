## ADDED Requirements

### Requirement: A read stays within the folder that the client names

`GET /api/v1/fs/read` MUST take the optional query value `within`, the absolute path of a folder. The server MUST remove each `.` and `..` segment of it as text, and it MUST resolve each symbolic link of it. With the value, the path MUST be in that folder as text, and the real path of the file MUST be in the real path of the folder, at any depth. Otherwise the server MUST answer 403 `forbidden`, and the response holds no byte of the file. The server MUST compare the text before it reads the disk, thus the answer for a path outside the folder does not tell whether the path exists. A link below the folder that stays below it MUST open.

A value that is empty, is not absolute, or holds a NUL byte MUST get 400 `validation_error`. An absent `within` MUST NOT limit the read. An absent file below the folder MUST get 404 `not_found`, also when the folder is absent. A value that names a file admits only that file.

With an `analysisId` too, the rule for the links of an analysis MUST also apply, and its refusal comes first. The server MUST open the path that it checked. A link that comes into this path after the check MUST NOT give a byte of its target.

#### Scenario: A file below the folder

- **GIVEN** the file `/data/report/images/plot.png`
- **WHEN** a client reads it with `within=/data/report`
- **THEN** the server answers 200 with the bytes of the file

#### Scenario: A link that leads outside the folder

- **GIVEN** a link `/data/report/plot.png` to a file outside `/data/report`
- **WHEN** a client reads the link with `within=/data/report`
- **THEN** the server answers 403 `forbidden`, and the response holds no byte of the target

#### Scenario: A link to a different folder of the project

- **GIVEN** a link in the folder of a report to a file of the Local files of the project
- **WHEN** a client reads the link with the `analysisId`, and with the folder of the report as `within`
- **THEN** the server answers 403 `forbidden`

#### Scenario: A path outside the folder

- **WHEN** a client reads `/data/report/../notes.txt` or `/data/report-2/plot.png` with `within=/data/report`
- **THEN** the server answers 403 `forbidden`

#### Scenario: A path outside the folder tells nothing

- **WHEN** a client reads an existing file, an absent file, and a file below an unreadable folder, each outside `/data/report`, with `within=/data/report`
- **THEN** each answer is the same 403 `forbidden`

#### Scenario: A folder behind a link

- **GIVEN** a link `/data/latest` to the folder `/data/report`
- **WHEN** a client reads `/data/latest/images/plot.png` with `within=/data/latest`
- **THEN** the server answers 200 with the bytes of the file

#### Scenario: An absent file below the folder

- **WHEN** a client reads a path below the folder that does not exist
- **THEN** the server answers 404 `not_found`

#### Scenario: A folder that is not absolute

- **WHEN** a client reads a file with an empty `within`, or with `within=report`
- **THEN** the server answers 400 `validation_error`, and `details.fieldErrors` names `within`

## MODIFIED Requirements

### Requirement: The file system routes read each path with no root limit

Each route under `/api/v1/fs` MUST take each path as an absolute path. The client MUST expand `~` with the home path before it sends a path. The server MUST remove each `.` and `..` segment of a path as text, before it resolves a symbolic link. Each path that a route gives MUST be absolute, with each symbolic link of its folders resolved. The one exception is `link.target` of a list entry, because it is the text that the link stores. The server MUST change a path to a relative path only inside its own code.

The routes MUST NOT limit a path to a root, except a read whose client names a folder with `within`. One rule for the links of an analysis applies to a preview and to a read with an `analysisId`. A person can browse and preview each place on the machine. The routes give what the same OS user can read with `ls -l` and `cat`. The routes MUST NOT write to the disk, with three exceptions. The guard of `analysisId` writes the lock file of the instance lock. The routes of the pins and of the recent files write their rows in the database of the server. `POST /api/v1/fs/folders` makes one empty folder for the picker. This write is permitted because it cannot change or remove data. The folder list, the recent-file read, and the input entries of the places read read the artifact ledger through the harness runtime for `origin` only. The places read also reads the run ledger, for the runs of an analysis only. Each route MUST answer while the boot of the runtime is not ready.

#### Scenario: A folder outside each analysis

- **WHEN** a client lists `/` before the runtime boot is ready
- **THEN** the server answers 200 with the entries of `/`, and no entry carries the content of a file

#### Scenario: A file outside each analysis

- **GIVEN** a file outside each workspace and outside each declared input
- **WHEN** a client reads the absolute path of the file before the runtime boot is ready
- **THEN** the server answers 200 with the bytes of the file

#### Scenario: A path with a parent segment

- **GIVEN** the file `/data/study/counts.csv`
- **WHEN** a client reads `/data/study/raw/../counts.csv`
- **THEN** the server answers 200 with the bytes of `/data/study/counts.csv`

#### Scenario: A pin writes a row and no file

- **WHEN** a client pins the folder `/data/study`
- **THEN** the database of the server holds the pin, and no file or folder on the disk changes
