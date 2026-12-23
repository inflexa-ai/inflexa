# analysis-service Specification

## MODIFIED Requirements

### Requirement: A new analysis needs no name and no folder

`POST /api/v1/analyses` MUST accept a request with no `name` and a request with no `folder`.

With no `name`, the analysis MUST get the first free name of `Untitled analysis`, `Untitled analysis 2`, `Untitled analysis 3`, and so on. A name is taken when an analysis of the project has it, with no regard to case. The read of the names and the insert MUST be one transaction. The slug of such an analysis MUST come from `Untitled analysis` by the slug rule of the folder, and MUST be picked under a lock of the folder. The lock MUST also cover the identity of a new folder. A blank `name` MUST get 400 `validation_error`.

With no `folder`, the folder MUST be the home folder of the named project, else the folder of the newest analysis of that project. For a project with neither, the server MUST make a new folder in `Inflexa` in the home folder of the person, and that folder MUST become the home folder of the project. The server MUST answer 400 `validation_error` with an error on `folder` when the request names no project, when the folder is not on the disk, and when the new folder cannot be made. Such a refusal MUST write no row, no marker, and no folder. A folder that is on the disk and is not writable MUST get the same 400.

#### Scenario: Only a project

- **GIVEN** a project with the home folder `/data/trial`
- **WHEN** a client creates an analysis with only the project
- **THEN** its name is `Untitled analysis`, and its workspace is in `/data/trial/.inflexa/analyses/`

#### Scenario: The first free number

- **GIVEN** a project with the analyses `untitled analysis` and `Untitled analysis 3`
- **WHEN** a client creates an analysis with no name
- **THEN** its name is `Untitled analysis 2`

#### Scenario: Two creations at the same time

- **WHEN** two clients create an analysis with only the same project at the same time
- **THEN** each creation succeeds, with its own name and its own workspace folder

#### Scenario: Two projects that share a folder

- **WHEN** two clients create an analysis in the same folder for different projects at the same time
- **THEN** each creation succeeds, with its own workspace folder

#### Scenario: A project with no home folder

- **GIVEN** a project with no home folder, whose newest analysis is in `/data/b`
- **WHEN** a client creates an analysis with only the project
- **THEN** its workspace is in `/data/b/.inflexa/analyses/`

#### Scenario: The first analysis of a project with no folder

- **GIVEN** an empty project `Melanoma cohort` with no home folder
- **WHEN** a client creates an analysis with only the project
- **THEN** its workspace is in `~/Inflexa/Melanoma cohort/.inflexa/analyses/`, and that folder is the home folder of the project

#### Scenario: Two first analyses at the same time

- **WHEN** two clients create the first analysis of one project with no folder at the same time
- **THEN** each analysis is in the one new folder, and no second folder exists, also when `~/Inflexa` is new and a folder above it is a link

#### Scenario: Another creation gives the project its folder first

- **GIVEN** a creation with only an empty project, which made its new folder and did not write its analysis
- **WHEN** another creation writes an analysis of that project in `/data/b`
- **THEN** the workspace of the first creation is in `/data/b/.inflexa/analyses/`, and its new folder is gone, also when `/data/b` is on another file system

#### Scenario: No folder is known

- **WHEN** a client creates an analysis with no folder and no project
- **THEN** the server answers 400 `validation_error` with an error on `folder`, and makes no analysis

#### Scenario: The new folder cannot be made

- **GIVEN** a file at `~/Inflexa`
- **WHEN** a client creates the first analysis of a project with no folder
- **THEN** the server answers 400 `validation_error` with an error on `folder`, and the file stays

#### Scenario: The folder is not on the disk

- **GIVEN** a project whose home folder is gone
- **WHEN** a client creates an analysis with only the project
- **THEN** the server answers 400 `validation_error` with an error on `folder`, and makes no folder

## ADDED Requirements

### Requirement: The folder of a project never takes a folder of the person

The server MUST NOT use a path in `~/Inflexa` that exists, also when it is an empty folder, a file, or a link. It MUST make the folder in one step that fails when the path exists. When the path exists, the server MUST try the name with ` 2`, ` 3`, and so on, up to 100. When each of them exists, the new folder cannot be made.

#### Scenario: A folder of that name exists

- **GIVEN** a folder `~/Inflexa/Melanoma cohort` with files of the person
- **WHEN** a client creates the first analysis of a new project `Melanoma cohort`
- **THEN** its workspace is in `~/Inflexa/Melanoma cohort 2`, and the first folder does not change

### Requirement: The name of a project gives the name of its folder

The folder name MUST come from the project name by one rule on each system:

- Control characters, bidi format characters, and byte order marks go.
- Each of `/ \ : * ? " < > |` becomes `-`.
- Dots and spaces at the two ends go, in any order.
- The name has at most 200 bytes of UTF-8, also with a prefix, and no character is cut.
- An empty result gives `Project`.
- A name that Windows reserves, also with an extension, gets `Project ` before it.

#### Scenario: A name that is no folder name

- **WHEN** the project is `IL6/IL8: a "pilot"`, `..`, `CON`, or `con.txt`
- **THEN** the folder is `IL6-IL8- a -pilot-`, `Project`, `Project CON`, or `Project con.txt`

### Requirement: A failed creation leaves no new folder

After a failed creation, the server MUST remove what it made: the anchor, the marker, and the folder. It MUST keep a folder that holds something else, and the anchor and the marker when an analysis uses them. When the project gets a folder from another creation and loses it before the server reads it, the server MUST answer 409 `conflict`.

#### Scenario: A failed creation

- **WHEN** a source rule refuses a path of the request
- **THEN** no folder is in `~/Inflexa`

#### Scenario: A failure after the folder is made

- **WHEN** the package farm of the analysis cannot be made
- **THEN** no folder is in `~/Inflexa`, the project has no home folder, and the next creation makes `~/Inflexa/<project>`

#### Scenario: The folder of the other creation is gone again

- **GIVEN** a creation that lost its new folder to another creation of the project
- **WHEN** the analysis of the other creation is deleted before the server reads the project again
- **THEN** the server answers 409 `conflict`, and no folder is in `~/Inflexa`

#### Scenario: The new folder holds something else

- **WHEN** a person puts a file in the new folder, and the creation then fails
- **THEN** the folder and the file stay

#### Scenario: The marker of the new folder is of another folder

- **WHEN** the new folder gets the marker of another folder, and the creation then fails
- **THEN** that marker and the anchor of the other folder stay
