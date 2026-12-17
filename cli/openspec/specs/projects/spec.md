# projects Specification

## Purpose
Optional, metadata-only grouping of analyses — create/list projects, attach/move/clear an analysis's project, and resolve `--project` by id or name — never required by any flow.

## Requirements

### Requirement: Create a project

The system SHALL register `inflexa project new <name> [--description <d>] [--tags <t,t,...>]` as a client of the local server. The command SHALL split the comma-separated `--tags` value into a list and send the name, the description, and the tags to `POST /api/v1/projects`. The server SHALL validate `name` as a `Str256`, and it SHALL refuse a tag that holds a comma. It SHALL trim each tag, drop a blank one, and call `createProject`, which mints `id = randomUUIDv7()` and timestamps inline. A duplicate name SHALL be rejected through the `projects.name` `UNIQUE` constraint, which the server answers as 409 `conflict`. The command SHALL print the message of a refusal and exit non-zero.

#### Scenario: Create a project with tags

- **WHEN** `inflexa project new trial-42 --tags genomics,qc` runs
- **THEN** a project named `trial-42` is created with tags `["genomics", "qc"]`

#### Scenario: Duplicate name is rejected

- **WHEN** `inflexa project new trial-42` runs and a project with that name exists
- **THEN** it prints "A project named "trial-42" already exists." and exits non-zero without creating a second project

#### Scenario: Blank name is rejected

- **WHEN** `inflexa project new "   "` runs
- **THEN** the server refuses the name with `validation_error`, and the command exits non-zero without creating a project

### Requirement: List projects

The system SHALL register `inflexa project ls` as a client of `GET /api/v1/projects`, which lists projects newest first, each with its analysis count, in pages. The server SHALL read each page with one statement that counts the analyses of each project, never one count query for each project. The command SHALL read the pages until the last one, and SHALL print "No projects." when the list is empty.

#### Scenario: List shows projects with counts

- **WHEN** `inflexa project ls` runs with one project that has one analysis
- **THEN** the project is listed with an analysis count of 1

#### Scenario: Empty message

- **WHEN** `inflexa project ls` runs with no projects
- **THEN** it prints "No projects."

### Requirement: Resolve --project by name or id

The system SHALL resolve a `--project` value by name or id (via `findProjectByRef`) wherever it is accepted — `inflexa ls`, `inflexa new`, and context resolution's project branch — passing the resolved id to the underlying query. Resolution SHALL be the single id-priority query, never read-by-id-then-by-name.

#### Scenario: Filter ls by project name

- **WHEN** `inflexa ls --project trial-42` runs
- **THEN** it lists the analyses whose project is `trial-42` (resolved by name to id)

#### Scenario: Create under a project by name

- **WHEN** `inflexa new "x" --project trial-42` runs
- **THEN** the new analysis's `projectId` is that project's id

### Requirement: Read one project by id

The server MUST give `GET /api/v1/projects/:projectId`. The response MUST be the project with its analysis count: the fields of one item of `GET /api/v1/projects`. The id MUST match exactly, and a project name MUST NOT match. An unknown id MUST give 404 `not_found`. One statement MUST read the project and its count. The route reads only SQLite, thus it MUST answer in each phase of the server.

#### Scenario: A project by its id

- **GIVEN** a project `p1` with two analyses
- **WHEN** a client sends `GET /api/v1/projects/p1`
- **THEN** the server answers 200 with the fields of `p1` and an analysis count of 2

#### Scenario: An unknown id

- **WHEN** a client sends `GET /api/v1/projects/nope`
- **THEN** the server answers 404 `not_found`

#### Scenario: A name does not match

- **GIVEN** a project named `trial-42` whose id is different
- **WHEN** a client sends `GET /api/v1/projects/trial-42`
- **THEN** the server answers 404 `not_found`

### Requirement: The project of a folder

A project MUST have an optional home folder, `projects.anchor_id`, and at most one project MUST have a given folder. The creation of an analysis with no named project MUST join the project of its folder. When the folder has no project, the creation MUST make one with that folder as its home. Its name MUST come from the base name of the folder with each control character, line or paragraph separator, and bidi format character removed, cut to 248 code points, and then trimmed, or `Project` when nothing is left, with the suffix ` (2)`, ` (3)`, and so on when a project has that name. The creation MUST check its item paths before it writes, and MUST make the project, the analysis, the Local files source, and its items in one transaction. The response of the creation and `inflexa new` MUST name the project and MUST tell when it is new. A prune of an anchor MUST leave its project, with no home folder.

#### Scenario: The first analysis in a folder makes its project

- **GIVEN** the folder `/data/trial` with no project
- **WHEN** `inflexa new "QC"` runs in `/data/trial`
- **THEN** a project `trial` with the home folder `/data/trial` exists, and analysis `QC` is in it
- **AND** the command prints that the project `trial` is new

#### Scenario: The second analysis joins the project of the folder

- **GIVEN** the folder `/data/trial` with its project `trial`
- **WHEN** `inflexa new "DE"` runs in `/data/trial`
- **THEN** analysis `DE` is in project `trial`, and no project is made

#### Scenario: A name that is taken gets a suffix

- **GIVEN** a project `trial` with no home folder
- **WHEN** the first analysis is made in the folder `/other/trial`
- **THEN** the new folder project is named `trial (2)`

#### Scenario: A folder name with control characters

- **GIVEN** the folder `/data/a\u001b[31mb` with no project
- **WHEN** the first analysis is made there
- **THEN** the new project is named `a[31mb`

#### Scenario: A refused item path makes no project

- **GIVEN** the folder `/data/trial` with no project
- **WHEN** `inflexa new "QC" ~/.ssh` runs in `/data/trial`
- **THEN** the command exits non-zero, and no project and no analysis exist

#### Scenario: A named project wins over the folder

- **GIVEN** the folder `/data/trial` with its project `trial`, and a project `cohort`
- **WHEN** `inflexa new "DE" --project cohort` runs in `/data/trial`
- **THEN** analysis `DE` is in project `cohort`

### Requirement: The analyses of a project are on one file system

The server MUST refuse with 409 `other_file_system` a creation of an analysis in a project, and a change of the project of an analysis, when the folder of a reachable analysis of the target project is on another device than the folder of the joining analysis. The 409 MUST name that folder. The server MUST `stat` each folder of the project with a deadline of 2 s, and a folder that is absent or does not answer in that time MUST NOT count. An empty project MUST accept each analysis. The view of a project MUST hide no sibling for its file system.

#### Scenario: A move to a project on another volume is refused

- **GIVEN** project `p2` whose analyses are in `/Volumes/lab/trial`, and analysis `x` in `/Users/ana/qc` on the system volume
- **WHEN** a client moves `x` into `p2`
- **THEN** the server answers 409 `other_file_system` that names `/Volumes/lab/trial`, and `x` keeps its project

#### Scenario: An absent volume does not block a join

- **GIVEN** project `p2` whose only analyses are on a disk that is not connected
- **WHEN** a client moves analysis `x` into `p2`
- **THEN** the move succeeds

### Requirement: Each analysis belongs to exactly one project

Each analysis MUST have a project. `analyses.project_id` MUST refuse null at each insert and update. No route, command, TUI picker, or Flamme surface MUST offer "no project".

#### Scenario: A null project is refused

- **WHEN** a client sends `PATCH {A}` with `project: null`
- **THEN** the server answers 400 `validation_error`, and the analysis keeps its project

### Requirement: A project with analyses cannot be deleted

`DELETE /api/v1/projects/:projectId` MUST refuse with 409 `conflict` and `details.analysisCount` while the project holds an analysis. The guard MUST be the foreign key of `analyses.project_id` in the delete statement, not a read before the write. The delete of an empty project MUST delete each of its sources and their items (`project-sources`) in the same transaction. The TUI and Flamme MUST show the refusal and MUST offer no other action in its place.

#### Scenario: A project with two analyses

- **GIVEN** project `p1` with two analyses
- **WHEN** a client sends `DELETE /api/v1/projects/p1`
- **THEN** the server answers 409 `conflict` with `details.analysisCount` 2, and `p1` and its analyses stay

#### Scenario: An empty project

- **GIVEN** project `p1` with no analysis and its Local files source with one item
- **WHEN** a client sends `DELETE /api/v1/projects/p1`
- **THEN** `p1` is gone, and its source is deleted

### Requirement: Move an analysis to another project

The system SHALL register `inflexa analysis set-project <analysis> <project>` as a client of the local server, with the project argument required. It SHALL resolve the analysis through the resolve route of the server. Then it SHALL send one `PATCH {A}` with the project reference in the field `project`. The server SHALL refuse `project: null` with 400 `validation_error`. It SHALL take the locks of the old and the new project in the order of their ids, and SHALL refuse a change with 409 `busy` and `details.reasons` while the analysis has active or paused work (`project-view`). It SHALL refuse a join on another file system with 409 `other_file_system`. It SHALL resolve the project with `findProjectByRef` BEFORE it writes, then set the analysis's `project_id` in one targeted `updateAnalysisProject` write, which reads the project row inside its `IMMEDIATE` transaction. A project reference that does not resolve, or a project that a concurrent delete removed before the write, SHALL be refused with 404 `not_found`. After the write, while it holds the locks, a server with a runtime SHALL move the rows of the analysis in the file index of the harness to the new project (`moveFileIndexToProject`). A move into the project that the analysis has already SHALL move the index again, thus it repairs a move that failed, but not while the analysis has work, because the open of that work moved the index and a move then can deadlock with its index writes. A failed move of the index SHALL NOT refuse the move. A server with no runtime SHALL move no index. In both cases the harness moves the index at the next turn open or plan approval of the analysis.

#### Scenario: Move an analysis to a project

- **WHEN** `inflexa analysis set-project x trial-42` runs
- **THEN** analysis `x` has `projectId` set to that project's id

#### Scenario: A move takes the file index along

- **GIVEN** a ready server, and analysis `x` in project `p1`
- **WHEN** a client moves `x` into project `p2`
- **THEN** the rows of `x` in the file index belong to `p2` before the next turn of `x`, and the server moves them after the write and under the locks of `p1` and `p2`

#### Scenario: A failed move of the index keeps the move

- **GIVEN** a ready server whose move of the file index fails
- **WHEN** a client moves analysis `x` into project `p2`
- **THEN** the server answers 200, and `x` is in `p2`

#### Scenario: A move into its own project moves the index again

- **GIVEN** a ready server, and analysis `x` in project `p2` after a move whose move of the index failed
- **WHEN** a client moves `x` into `p2` again
- **THEN** the server moves the rows of `x` in the file index to `p2`

#### Scenario: A move into its own project during work moves no index

- **GIVEN** a ready server, and analysis `x` in project `p2` with a turn in flight
- **WHEN** a client moves `x` into `p2`
- **THEN** the server answers 200, and moves no row of the file index

#### Scenario: A server with no runtime moves no index

- **GIVEN** a server whose runtime is not ready
- **WHEN** a client moves analysis `x` into project `p2`
- **THEN** `x` is in `p2`, and the server moves no row of the file index

#### Scenario: The project argument is required

- **WHEN** `inflexa analysis set-project x` runs with no project argument
- **THEN** the command prints its usage and exits non-zero, and analysis `x` keeps its project

#### Scenario: Unknown project does not change the analysis

- **WHEN** the named project does not resolve
- **THEN** the command exits with an error and the analysis's existing `projectId` is unchanged
