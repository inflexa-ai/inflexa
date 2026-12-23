# analysis-service Specification

## ADDED Requirements

### Requirement: A new analysis needs no name and no folder

`POST /api/v1/analyses` MUST accept a request with no `name` and a request with no `folder`.

With no `name`, the analysis MUST get the first free name of `Untitled analysis`, `Untitled analysis 2`, `Untitled analysis 3`, and so on. A name is taken when an analysis of the project has it, with no regard to case. The read of the names and the insert MUST be one transaction. The slug of such an analysis MUST come from `Untitled analysis` by the slug rule of the folder, and MUST be picked under a lock of the folder. The lock MUST also cover the identity of a new folder. A blank `name` MUST get 400 `validation_error`.

With no `folder`, the folder MUST be the home folder of the named project, else the folder of the newest analysis of that project. The server MUST answer 400 `validation_error` with an error on `folder` when the request names no project, when the project has no such folder, and when the folder is not on the disk. Such a refusal MUST write no row, no marker, and no folder.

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

#### Scenario: No folder is known

- **WHEN** a client creates an analysis with no folder in an empty project with no home folder, or with no project
- **THEN** the server answers 400 `validation_error` with an error on `folder`, and makes no analysis

#### Scenario: The folder is not on the disk

- **GIVEN** a project whose home folder is gone
- **WHEN** a client creates an analysis with only the project
- **THEN** the server answers 400 `validation_error` with an error on `folder`, and makes no folder

### Requirement: An analysis with no name takes the name of its goal one time

At the end of each chat turn, the server MUST name an analysis that still has the name that the server gave it. This includes a wake turn and a turn that a restart continues. If the analysis has an active goal, the server MUST rename the analysis to the name of that goal (the harness spec `memory-module`). The rename MUST be one conditional `UPDATE`, and MUST occur one time. After a rename by a person, the server MUST NOT change the name. The slug and the workspace folder MUST stay. A failure MUST go to the log, and MUST NOT change the end of the turn.

#### Scenario: The goal gives the name

- **GIVEN** an analysis that the server named `Untitled analysis`
- **WHEN** a chat turn ends and the analysis has the goal "IL16 in responders"
- **THEN** its name is "IL16 in responders", and its slug is the same as before

#### Scenario: The next goal changes nothing

- **GIVEN** an analysis that took the name of its goal
- **WHEN** the goal changes and a chat turn ends
- **THEN** the name stays

#### Scenario: A person renamed the analysis

- **GIVEN** an analysis that a person renamed, also to `Untitled analysis`
- **WHEN** a chat turn ends and the analysis has a goal
- **THEN** the name of the person stays

#### Scenario: A turn that no request started

- **GIVEN** an analysis that the server named
- **WHEN** a wake turn, or a turn that a restart of the server continues, ends and the analysis has a goal
- **THEN** the analysis has the name of the goal

#### Scenario: No goal yet

- **WHEN** a chat turn ends and the analysis has no active goal
- **THEN** the name stays, and the end of a later turn can still rename the analysis
