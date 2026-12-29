## ADDED Requirements

### Requirement: The server lists the named regions of a file

`GET /api/v1/projects/:projectId/files/regions?path=` MUST answer 200 with `{ regions }`: the regions of that file in that project, the oldest first, with no pages. Each region MUST have the form of `@inflexa-ai/harness/contracts/file-regions`, with `author` `null`. An absent or empty `path` MUST get 400 `validation_error`.

#### Scenario: Two regions of a file

- **GIVEN** a file with a region, and a later region
- **WHEN** a client lists the regions of the file
- **THEN** `regions` holds the first region, then the later one, and no region of another file

### Requirement: A person adds a named region

`POST /api/v1/projects/:projectId/files/regions` MUST answer 201 with the region, and 400 `validation_error` for a body that the contract refuses. For a file with 200 regions in the project, it MUST answer 409 `conflict` with `details.reason` `region_limit_reached`. When the regions of a file hold too many names and outlines together, it MUST answer 409 `conflict` with `details.reason` `region_size_limit_reached`.

#### Scenario: A full file

- **GIVEN** a file with 200 regions
- **WHEN** a client adds one more
- **THEN** the server answers 409 `conflict` with the reason `region_limit_reached`

#### Scenario: The regions of a file are too large

- **GIVEN** a file whose regions are at the limit of their size
- **WHEN** a client adds a region, or gives one a larger place
- **THEN** the server answers 409 `conflict` with the reason `region_size_limit_reached`, and each region stays

### Requirement: A person changes or deletes a named region

`PATCH /api/v1/projects/:projectId/files/regions/:regionId` MUST take `updatedAt`, and `name`, `place` with `versionTag`, or both, and answer 200 with the region, and 404 `not_found` for a region that is gone. `updatedAt` is the text of the region that the client read. When the region has another one now, the server MUST write nothing and answer 409 `stale_revision` with the current region in `region`. A body with no correct `updatedAt` MUST get 400 `validation_error` with the message `Reload the page`. A body with neither, a `place` without `versionTag`, a `versionTag` without `place`, a `place` that the contract refuses, and a `place` of another kind MUST get 400 `validation_error`. A size over the limit MUST get 409 `region_size_limit_reached`. A rename MUST keep the version tag, and each change MUST keep the author. `DELETE` MUST answer 204, also for a region that is gone. To each route, a region of another project is gone.

#### Scenario: Two windows with one region

- **GIVEN** a region that two windows opened, and a new name that the first one saved
- **WHEN** the second window saves its own name
- **THEN** the server answers 409 `stale_revision` with the region of the first one, and the region stays

#### Scenario: A page from before the update of the server

- **WHEN** a client changes a region and sends no `updatedAt`
- **THEN** the server answers 400 `validation_error` with the message `Reload the page`, and the region stays

#### Scenario: A new place on a new version of the file

- **WHEN** a client gives a region a new `place` with the `versionTag` of the file
- **THEN** the region holds the new place and that version, and it keeps its name and its author

#### Scenario: A region of another project

- **WHEN** a client lists, renames, or deletes a region of project Q under project P
- **THEN** the list is empty, the rename gets 404, the delete gets 204, and the region of Q does not change

### Requirement: The delete of a project removes its regions

When a person deletes a project, the server MUST delete the regions of its files. When Postgres is down at the delete, the server MUST delete them at the next start that is ready, or at the next delete. It MUST NOT delete the regions of a project for another reason, also not when SQLite does not hold the project.

#### Scenario: A deleted project

- **WHEN** a person deletes a project whose files have regions
- **THEN** no region of that project stays

#### Scenario: A delete while Postgres is down

- **GIVEN** a project with regions, and a runtime that is not ready
- **WHEN** a person deletes the project, and the runtime becomes ready
- **THEN** no region of that project stays

#### Scenario: An older copy of the SQLite file

- **WHEN** a person restores a copy of the SQLite file from before a project
- **THEN** the regions of that project stay

#### Scenario: A delete that is refused

- **WHEN** a person deletes a project that holds an analysis
- **THEN** the server answers 409 `conflict`, and each region stays

### Requirement: The region routes need the runtime and a project

Each route of the regions takes the id or the name of a project. An unknown project MUST get 404 `not_found`. While the runtime is not ready, each route MUST answer 503 `unavailable`.

#### Scenario: An unknown project

- **WHEN** a client lists the regions of a file in a project that does not exist
- **THEN** the server answers 404 `not_found`

### Requirement: The path of a person names the file of a region

`path` is the absolute path that the server gave to the client. The server MUST map a path at or below a live item of the source of the project to the entry of that item, and a path in the workspace of an analysis of the project to that analysis. A path whose file has no region, or is not on the disk and has no key, gives an empty list. For each other path, the list MUST be empty, and `POST` MUST answer 409 `conflict` with `details.reason` `not_in_project`.

#### Scenario: The person and the agent name one file

- **GIVEN** a region that a client added with the path of a file in a source folder
- **WHEN** an agent reads the regions of the staged entry of that file
- **THEN** it gets that region

#### Scenario: A file that is gone

- **WHEN** a client lists the regions of a file that is no longer on the disk
- **THEN** the server answers 200

#### Scenario: A new region on a file that is gone

- **WHEN** a client adds a region to a path of the project with no file
- **THEN** the server answers 404 `not_found`

#### Scenario: A file outside the project

- **WHEN** a client adds a region to a file that is in no source and in no analysis of the project
- **THEN** the server answers 409 with the reason `not_in_project`

## MODIFIED Requirements

### Requirement: The API has one error body and one list shape

Each error response MUST have the body `{error, message, details?}`, and each code MUST have one status:

| Code | Status |
|-|-|
| `invalid_json`, `validation_error` | 400 |
| `unauthorized` | 401 |
| `forbidden` | 403 |
| `not_found` | 404 |
| `conflict`, `busy`, `locked`, `agent_thread` | 409 |
| `body_too_large` | 413 |
| `range_not_satisfiable` | 416 |
| `internal_error` | 500 |
| `unavailable`, `draining` | 503 |

A `validation_error` MUST carry the zod flatten output in `details`. A 500 MUST carry a generic message, and the cause MUST go only to the log. An unknown path MUST get 404 `not_found`.

Each list MUST take the query values `page` (zero-based, default 0) and `perPage` (default 100, cap 200). A bad value MUST fall back to the default, and it MUST NOT give a 400. A `page` whose offset, the page times `perPage`, is not a safe integer is a bad value. The response MUST be `{<resource>: T[], total, page, perPage, hasMore}`, where the key names the resource. A list MUST add a different field to this shape only when its own requirement names that field, for example `folder` of the folder list.

The transcript read `GET {T}/messages` is the one list that pages by a cursor. It takes `before` and `limit` in place of `page` and `perPage`, as its own requirement states.

These lists have no page. The recent-file read `GET /api/v1/fs/recents` takes `limit` in place of `page` and `perPage`, and it gives `{entries}` only. The pins of a project, `GET /api/v1/projects/:projectId/evidence-pins`, take no `page`, `perPage`, or `limit`, and they give `{pins}` only. The regions of a file, `GET /api/v1/projects/:projectId/files/regions`, take `path` and no `page`, `perPage`, or `limit`, and they give `{regions}` only. The requirement of each one states it.

#### Scenario: A body that is not JSON

- **WHEN** a client sends `POST /api/v1/projects` with a body that is not JSON
- **THEN** the server answers 400 with the error `invalid_json`

#### Scenario: A bad page value

- **WHEN** a client sends `GET /api/v1/projects?perPage=abc`
- **THEN** the server answers with `perPage` 100

#### Scenario: A page past the safe integers falls back

- **WHEN** a client sends `GET /api/v1/projects?page=99999999999999999999`
- **THEN** the server answers 200 with `page` 0

#### Scenario: The recent-file read has no page

- **WHEN** a client sends `GET /api/v1/fs/recents?page=2`
- **THEN** the server answers 200 with `{entries}` and no paging fields, and `page` changes nothing
