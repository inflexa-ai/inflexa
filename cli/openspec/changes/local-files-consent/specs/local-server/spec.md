## MODIFIED Requirements

### Requirement: An add tells when staging will copy the inputs

`POST /api/v1/analyses/link-probe` takes `{ folder, paths }` for a new analysis, and `POST /api/v1/projects/:projectId/sources/link-probe` takes `{ paths }` for a project. Each MUST apply the source rules first, and MUST answer 400 `validation_error` for a refused path. A request of a probe, of an add, and of a creation MUST name at most 1000 paths, and the probe of a project MUST answer 404 for a project that does not exist. Each MUST answer `{ copyWarning, copyPaths }`: `copyWarning` is a warning when the sources dir cannot link, the path is on another device than the sources dir, or, for the probe of a project, the path is an item of the project whose last pass counted an uncopied file (`project-sources`, "Staging links each file, and copies only a file that cannot be linked"), or `null`. `copyPaths` is the real paths that the warning names, and is empty when it is `null`. A probe MUST read only the `stat` of each path, and MUST open no file of it. A probe changes no source, no item, and no row.

`POST /api/v1/analyses` with paths and `POST /api/v1/projects/:projectId/sources` MUST take an optional `copy`, the consent of the person to a copy (`project-sources`, "A copy needs the consent of the person"): the list of the `copyPaths` of the warning that the person saw. When the probe of the paths of the request warns and `copy` does not name each path that this warning names, each MUST answer 409 `conflict` with the warning in the message and `{ copyWarning, copyPaths }` of this warning in `details`, and MUST make no analysis, no project, no source, and no item. Thus a path that the shown warning did not name gets no consent. Else each MUST add the items to the Local files source of the project, with the consent for the paths that the warning names, and MUST give `copyWarning` in the response when the probe of the added paths warns. The TUI MUST probe before it creates an analysis with paths or adds an item, MUST ask "Continue?" with the warning before the add, and MUST send the `copyPaths` of the probe after "Continue". "Manage Local files" MUST probe the added paths and each kept item whose last pass counted an uncopied file, and no other kept item. A file that needs a copy for a reason that the probe cannot see is not copied: the source view shows the warning after that pass, and the probe of the item warns from then on. The approval request of the `manage_sources` tool MUST show the warning, thus the one approval of the person covers the copy.

#### Scenario: A source on a different volume warns

- **GIVEN** project `p1`, and a path on another volume than the sources dir
- **WHEN** a client sends `POST /api/v1/projects/p1/sources/link-probe` with that path
- **THEN** the server answers 200 with a `copyWarning` that tells the user that staging copies the bytes, and `copyPaths` that names the path

#### Scenario: The tool asks before a copy

- **WHEN** the agent adds an item that staging must copy
- **THEN** the approval request shows the warning, and the source has no new item until the person approves

#### Scenario: An add with a warning and no consent adds nothing

- **GIVEN** project `p1`, and a path on another volume than the sources dir
- **WHEN** a client sends `POST /api/v1/projects/p1/sources` with that path and no `copy`
- **THEN** the server answers 409 `conflict` with the `copyWarning` and the `copyPaths` in `details`, and the project has no new item

#### Scenario: A creation with a warning and no consent makes nothing

- **GIVEN** a path on another volume than the sources dir
- **WHEN** a client sends `POST /api/v1/analyses` with that path and no `copy`
- **THEN** the server answers 409 `conflict` with the `copyWarning` in `details`, and makes no analysis

#### Scenario: An add with the consent stages a copy

- **GIVEN** project `p1`, and a path on another volume than the sources dir
- **WHEN** a client sends `POST /api/v1/projects/p1/sources` with that path, and `copy` that names the path
- **THEN** the server answers 201 with the `copyWarning`, and the next pass copies the files of the item

#### Scenario: A consent that misses a warned path adds nothing

- **GIVEN** project `p1`, and two paths on another volume than the sources dir
- **WHEN** a client sends `POST /api/v1/projects/p1/sources` with the two paths, and `copy` that names only the first path
- **THEN** the server answers 409 `conflict` with the two paths in the `copyPaths` of `details`, and the project has no new item


### Requirement: The server gives the synthesis of a run

`GET {A}/run/:runId/synthesis` MUST give `{ status, reason, synthesis }`:

- `status` is the synthesis outcome of the run row: `produced`, `skipped_no_summaries`, `skipped_blocker`, `failed`, or `null` when the row records no outcome.
- `reason` is the synthesis reason of the run row, or `null`.
- `synthesis` is the flat `data-run-synthesis` part of the synthesis record of the run, with the references of each finding. It is the part that the run stream carries.

The run row is the authority on whether a synthesis exists. Thus the server MUST read the record only when `status` is `produced`, and `synthesis` MUST be `null` for each other status. When `status` is `produced`, `synthesis` MUST be `null` in these cases, and the server MUST log a warning:

- the workspace folder of the analysis does not resolve, or does not exist
- the record is absent, is not readable, holds more than 1 MiB, or fails the stored synthesis schema

One read of the record of a run MUST be in flight at one time: a request that comes while a read of the same analysis and run is in flight MUST wait for that read and give its result. Thus a client that tries the request again after its deadline adds no read.

A run of a different analysis, and an id that names no run, MUST get 404 `not_found`. The route needs the harness runtime, thus it MUST answer 503 `unavailable` before the phase is `ready`. A failed read of the run row MUST give 500 `internal_error`.

#### Scenario: A produced synthesis

- **GIVEN** run `r1` whose synthesis outcome is `produced`, with its record on disk
- **WHEN** a client sends `GET /api/v1/analyses/a1/run/r1/synthesis`
- **THEN** the server answers with `status` `produced` and the synthesis part, and each finding has its references

#### Scenario: A skipped synthesis

- **GIVEN** run `r1` whose synthesis outcome is `skipped_blocker` with a reason
- **WHEN** a client reads the synthesis of `r1`
- **THEN** the server answers with `status` `skipped_blocker`, the reason, and `synthesis` `null`

#### Scenario: A record in a folder that is not writable

- **GIVEN** run `r1` whose outcome is `produced`, with its record in a workspace folder that is readable but not writable
- **WHEN** a client reads the synthesis of `r1`
- **THEN** the server answers with the synthesis part

#### Scenario: A produced outcome with no record

- **GIVEN** run `r1` whose outcome is `produced`, and whose record is gone from the disk
- **WHEN** a client reads the synthesis of `r1`
- **THEN** the server answers 200 with `status` `produced` and `synthesis` `null`

#### Scenario: A run of a different analysis

- **WHEN** a client reads the synthesis of a run of analysis `a2` under analysis `a1`
- **THEN** the server answers 404 `not_found`

#### Scenario: A retry joins the read in flight

- **GIVEN** run `r1` whose outcome is `produced`, and a read of its record that does not end
- **WHEN** a client reads the synthesis of `r1` two more times
- **THEN** the server has one read of the record in flight, and each request gets the result of that read when it ends
