# Spec Delta

## ADDED Requirements

### Requirement: An analysis moves to another project

The system SHALL register `inflexa analysis set-project <analysis> <project>` as a client of the local server, with the project argument required. It SHALL resolve the analysis through the resolve route of the server. Then it SHALL send one `PATCH {A}` with the project reference in the field `project`. The server SHALL refuse `project: null` with 400 `validation_error`. It SHALL take the locks of the old and the new project in the order of their ids, and SHALL refuse a change with 409 `busy` and `details.reasons` while the analysis has active or paused work (`project-view`). It SHALL refuse a join on another file system with 409 `other_file_system`. It SHALL resolve the project with `findProjectByRef` BEFORE it writes, then set the analysis's `project_id` in one targeted `updateAnalysisProject` write, which reads the project row inside its `IMMEDIATE` transaction. A project reference that does not resolve, or a project that a concurrent delete removed before the write, SHALL be refused with 404 `not_found`. After the write, while it holds the locks, a server with a runtime SHALL move the files of the analysis in the records of the harness to the new project (`moveAnalysisToProject`). A move into the project that the analysis has already SHALL move the files again, thus it repairs a move that failed, but not while the analysis has work, because the open of that work moved the files. A failed move of the files SHALL NOT refuse the move. A server with no runtime SHALL move no files. In both cases the harness moves the files at the next turn open or plan approval of the analysis.

#### Scenario: Move an analysis to a project

- **WHEN** `inflexa analysis set-project x trial-42` runs
- **THEN** analysis `x` has `projectId` set to that project's id

#### Scenario: A move takes the files along

- **GIVEN** a ready server, and analysis `x` in project `p1`
- **WHEN** a client moves `x` into project `p2`
- **THEN** the files of `x` belong to `p2` in the records of the harness before the next turn of `x`, and the server moves them after the write and under the locks of `p1` and `p2`

#### Scenario: A failed move of the files keeps the move

- **GIVEN** a ready server whose move of the files fails
- **WHEN** a client moves analysis `x` into project `p2`
- **THEN** the server answers 200, and `x` is in `p2`

#### Scenario: A move into its own project moves the files again

- **GIVEN** a ready server, and analysis `x` in project `p2` after a move that did not move the files
- **WHEN** a client moves `x` into `p2` again
- **THEN** the server moves the files of `x` to `p2` in the records of the harness

#### Scenario: A move into its own project during work moves no files

- **GIVEN** a ready server, and analysis `x` in project `p2` with a turn in flight
- **WHEN** a client moves `x` into `p2`
- **THEN** the server answers 200, and moves no files

#### Scenario: A server with no runtime moves no files

- **GIVEN** a server whose runtime is not ready
- **WHEN** a client moves analysis `x` into project `p2`
- **THEN** `x` is in `p2`, and the server moves no files

#### Scenario: The project argument is required

- **WHEN** `inflexa analysis set-project x` runs with no project argument
- **THEN** the command prints its usage and exits non-zero, and analysis `x` keeps its project

#### Scenario: Unknown project does not change the analysis

- **WHEN** the named project does not resolve
- **THEN** the command exits with an error and the analysis's existing `projectId` is unchanged

## REMOVED Requirements

### Requirement: Move an analysis to another project
**Reason**: The harness keeps one item for each file and one record for the project of an analysis, and no file index.
**Migration**: See the requirement "An analysis moves to another project".
