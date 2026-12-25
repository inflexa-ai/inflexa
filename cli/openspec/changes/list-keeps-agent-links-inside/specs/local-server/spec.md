## RENAMED Requirements

- FROM: `### Requirement: A preview and a read of an analysis keep the links of an agent inside the project`
- TO: `### Requirement: A preview, a read, and a list of an analysis keep the links of an agent inside the project`

## MODIFIED Requirements

### Requirement: The file system routes read each path with no root limit

Each route under `/api/v1/fs` MUST take each path as an absolute path. The client MUST expand `~` with the home path before it sends a path. The server MUST remove each `.` and `..` segment of a path as text, before it resolves a symbolic link. Each path that a route gives MUST be absolute, with each symbolic link of its folders resolved. The one exception is `link.target` of a list entry, because it is the text that the link stores. The server MUST change a path to a relative path only inside its own code.

The routes MUST NOT limit a path to a root, except a read whose client names a folder with `within`. One rule for the links of an analysis applies to a preview, to a read, and to a list with an `analysisId`. A person can browse and preview each place on the machine. The routes give what the same OS user can read with `ls -l` and `cat`. The routes MUST NOT write to the disk, with three exceptions. The guard of `analysisId` writes the lock file of the instance lock. The routes of the pins and of the recent files write their rows in the database of the server. `POST /api/v1/fs/folders` makes one empty folder for the picker. This write is permitted because it cannot change or remove data. The folder list, the recent-file read, and the input entries of the places read read the artifact ledger through the harness runtime for `origin` only. The places read also reads the run ledger, for the runs of an analysis only. Each route MUST answer while the boot of the runtime is not ready.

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

### Requirement: A preview, a read, and a list of an analysis keep the links of an agent inside the project

An agent can write into the workspace of its analysis and into the download folder of the project. `GET /api/v1/fs/preview`, `GET /api/v1/fs/read`, and `GET /api/v1/fs/list` with an `analysisId` MUST follow the path link by link. A link that one of these folders holds MUST end in the workspace, in the download folder, or in the Local files of the project. Otherwise the server MUST answer 403 `forbidden` with `details.code` `outside_project`, and the response holds no byte and no entry of the target. The message MUST give the reason, and it MUST say that the person can open the folder of the target directly.

The folder that holds the link decides, not the start of the path. Thus a link of the person into the workspace does not open a link of the workspace that leads outside. The download folder counts as a folder of the agent, also when it is inside a folder of the Local files.

When the disk does not show one of these folders now, the rule MUST apply to each link, because the link can be in that folder.

A link in each other folder is the work of the person, and it MUST open as before. A path with no link MUST open as before. The server looks for the target before it applies the rule, thus a link to an absent path MUST answer 404 `not_found`, also when that path is outside the project. A request with no `analysisId` MUST NOT get this rule, thus the file picker can open each place on the machine. The list of the folder that holds a link MUST show the link and its facts as before. `itemCount` of a link to a folder is the count of the target, as `size` and the other facts are of the target.

The server MUST open the path that it checked. A link that comes into this path after the check MUST NOT give a byte of its target. For a list, the server MUST make sure before and after the read that the path is still the folder that it opened. Otherwise it MUST answer 403 `forbidden`.

#### Scenario: A link of the workspace that leads outside

- **GIVEN** a link in the workspace of analysis `a1` to a file outside the project
- **WHEN** a client asks for the preview or the bytes of the link with `analysisId=a1`
- **THEN** the server answers 403 `forbidden` with `details.code` `outside_project`

#### Scenario: A link of the download folder

- **GIVEN** a link in the download folder of the project to a file outside the project
- **WHEN** a client asks for the preview or the bytes of the link with the `analysisId`
- **THEN** the server answers 403 `forbidden` with `details.code` `outside_project`

#### Scenario: A link inside the project

- **GIVEN** a link in the workspace to a file of the Local files of the project
- **WHEN** a client asks for the preview or the bytes of the link with the `analysisId`
- **THEN** the server gives the file

#### Scenario: A link of the person

- **GIVEN** a link to a file outside the project, in a folder of the Local files that is not the download folder
- **WHEN** a client asks for the preview or the bytes of the link with the `analysisId`
- **THEN** the server gives the file

#### Scenario: A link that comes after the check

- **GIVEN** a file of the workspace that becomes a link to outside after the server checked the path
- **WHEN** the server opens the path
- **THEN** the open fails, and the response holds no byte of the target

#### Scenario: The folder of the analysis is not on the disk

- **GIVEN** an analysis whose folder the disk does not show now
- **WHEN** a client asks for the bytes of a link that leads outside the project, with the `analysisId`
- **THEN** the server answers 403 `forbidden` with `details.code` `outside_project`

#### Scenario: A link with no analysis

- **WHEN** a client asks for the preview or the bytes of a link with no `analysisId`
- **THEN** the server gives the target of the link

#### Scenario: A list through a link of an agent

- **GIVEN** a link in the workspace, or in the download folder, to a folder outside the project
- **WHEN** a client lists the link, or a folder below it, with the `analysisId`
- **THEN** the server answers 403 `forbidden` with `details.code` `outside_project`, and the message says that the person can open the folder of the target directly

#### Scenario: A list through a link of the person

- **GIVEN** a link to a folder on a different disk, in a folder of the Local files that is not the download folder
- **WHEN** a client lists the link, or a folder below it, with the `analysisId`
- **THEN** the server gives the entries of the folder

#### Scenario: A link that comes during a list

- **GIVEN** a folder of the workspace that becomes a link to outside after the server checked the path
- **WHEN** the server ends the list in the folder
- **THEN** the server answers 403 `forbidden`, and the response holds no entry of the target
