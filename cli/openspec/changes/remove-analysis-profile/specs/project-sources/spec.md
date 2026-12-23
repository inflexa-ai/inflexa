# Spec Delta

## MODIFIED Requirements

### Requirement: The start sweep removes what names no source

At each start, the server MUST run the sweep in the background at the ready edge of the runtime, and MUST serve each route during the sweep. The queues of the sources MUST start after the sweep. The sweep MUST remove each real folder of the sources dir whose name is a UUIDv7 and names no source row, after it removes its profile and its farm; and MUST remove the profile of each source id of its Postgres that SQLite does not hold. It MUST NOT follow a symbolic link in the sources dir. A source row with no root folder MUST stay. A sweep that fails MUST log its error, and the queues of the sources MUST start in each case.

#### Scenario: A setup route serves during the sweep

- **GIVEN** a server whose start sweep runs
- **WHEN** a client calls a route under `/api/v1/setup`
- **THEN** the route answers with no wait for the sweep

#### Scenario: The sweep removes a root with no row

- **GIVEN** a folder of the sources dir whose name is a UUIDv7 that names no source
- **WHEN** the server starts
- **THEN** the folder and its profile are gone

#### Scenario: The sweep removes a profile with no row and no folder

- **GIVEN** a profile for a source id that SQLite does not hold, with no folder
- **WHEN** the server starts
- **THEN** that profile is gone

#### Scenario: A failed sweep starts the queues

- **GIVEN** a start sweep whose read of Postgres fails
- **WHEN** a client adds an item
- **THEN** the server logs the error of the sweep, and the pass of the source runs

#### Scenario: A profile whose workflow ended

- **GIVEN** a source with a `running` profile row whose workflow DBOS gave up, and no change of its files
- **WHEN** the server starts, and a person refreshes the source
- **THEN** `inflexa source ls` shows `failed` before the refresh, and the refresh starts a new profile
