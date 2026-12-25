## ADDED Requirements

### Requirement: The server lists the pins of a project

`GET /api/v1/projects/:projectId/evidence-pins` takes the id or the name of a project. It MUST answer 200 with `{ pins }`: each pin of each analysis that is in the project now, the newest first, with no pages. Each pin MUST have only `id`, `analysisId`, `kind`, `evidenceId`, and `pinnedAt`, an ISO 8601 time. The route MUST NOT need the runtime. An unknown project MUST get 404 `not_found`, from this route and from each other route of the pins.

#### Scenario: Pins of two analyses

- **GIVEN** a project with a pinned finding of one analysis, and a later pinned file of another analysis
- **WHEN** a client lists the pins
- **THEN** `pins` holds the file first, then the finding

#### Scenario: An analysis moves

- **GIVEN** an analysis with a pin
- **WHEN** a person moves the analysis to another project
- **THEN** the list of the new project has the pin, and the list of the old project does not

#### Scenario: An analysis is deleted

- **WHEN** a person deletes an analysis with a pin
- **THEN** the list does not have the pin

### Requirement: A person pins a finding or a file for a project

`POST /api/v1/projects/:projectId/evidence-pins` MUST take `{ analysisId, kind, evidenceId }`. The `kind` says what `evidenceId` is:

- `finding`: the id of a finding of the analysis, 1 to 128 characters with no control character.
- `file`: the path of a file relative to the workspace folder of the analysis, by the path rule of the artifact list (`isItemPath` of the harness).

The server MUST answer 400 `validation_error` for another `kind`, or for an `evidenceId` that its kind does not permit.

#### Scenario: A path that is not canonical

- **WHEN** a client pins the file `../a.png`, `/a.png`, `runs//a.png`, `./a.png`, `runs/`, or `runs\..\a.png`
- **THEN** the server answers 400 `validation_error`

### Requirement: One finding or file has one pin

`POST /api/v1/projects/:projectId/evidence-pins` MUST answer:

- 201 with the new pin.
- 200 with the pin that exists. It keeps its first time, also in a project at the limit.
- 404 `not_found` for an analysis that is not one of the project.
- 409 `conflict` with `details.reason` `pin_limit_reached` for a new pin in a project with 200 pins or more, also when two requests come at the same time.

The server MUST NOT make sure that the finding or the file exists.

#### Scenario: A second pin of the same file

- **WHEN** a client pins `{ kind: "file", evidenceId: "runs/1/volcano.png" }` two times
- **THEN** the first answer is 201, and the second one is 200 with the same pin

#### Scenario: An analysis of another project

- **WHEN** a client pins a finding of an analysis of another project, also one that has a pin
- **THEN** the server answers 404 `not_found`

#### Scenario: A full project

- **GIVEN** a project with 200 pins
- **WHEN** a client pins another finding
- **THEN** the server answers 409 `conflict` with `details.reason` `pin_limit_reached`, and stores nothing

### Requirement: A person removes a pin

`DELETE /api/v1/projects/:projectId/evidence-pins/:pinId` MUST remove the pin and answer 204, also for a pin that is gone. It MUST NOT remove a pin of another project.

#### Scenario: A pin of another project

- **WHEN** a client removes a pin of project Q under project P
- **THEN** the server answers 204, and the pin of Q stays
