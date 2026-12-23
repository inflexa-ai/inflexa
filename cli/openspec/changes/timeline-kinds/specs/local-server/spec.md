## MODIFIED Requirements

### Requirement: The server gives the timeline of an analysis

`GET {A}/timeline` MUST give one page of the timeline of the harness, `{ events, nextCursor }`. The query values are:

- `kinds`: a comma-separated list of event kinds. An absent value selects each kind. An empty or unknown member MUST get 400 `validation_error`.
- `limit`: the count of events, 50 by default. A value above 100 gives 100, and a value that is not a positive integer gives the default.
- `cursor`: the `nextCursor` of the page before. A cursor that the harness refuses MUST get 400 `validation_error`.

The route needs the runtime, thus it MUST answer 503 `unavailable` before the phase is `ready`.

#### Scenario: Two pages

- **GIVEN** an analysis with three events
- **WHEN** a client reads with `limit=2`, and then with the cursor of that page
- **THEN** the first page has two events and a cursor, and the second page has the last event and the cursor `null`

#### Scenario: An unknown kind

- **WHEN** a client reads with `kinds=runResumed`
- **THEN** the server answers 400 `validation_error`

#### Scenario: A bad cursor

- **WHEN** a client reads with `cursor=not-a-cursor`
- **THEN** the server answers 400 `validation_error`

#### Scenario: A request with no kinds gives the new kinds

- **GIVEN** an analysis with an approved plan, a run that paused, and a file that a chat wrote
- **WHEN** a client reads with no `kinds`
- **THEN** the page holds `planApproved`, `runPaused`, and `fileWritten`

### Requirement: Thread routes refuse unknown thread ids and omit multi-session mutations

`POST {T}/chat`, `GET {T}/stream`, `GET {T}/agents`, `DELETE {T}/inbox/:messageId`, and `GET {T}/background` MUST return `404 not_found` when `threadId` does not name a live thread of `analysisId`. Multi-session mutation routes (`PATCH {T}`, `DELETE {T}`, `POST {T}/restore`, `POST {T}/purge`) MUST NOT be mounted.

#### Scenario: Unknown thread id is refused on chat and stream

- **GIVEN** an analysis with a booted runtime and an uncreated UUID `t-new`
- **WHEN** a client sends `POST /api/v1/analyses/a1/threads/t-new/chat` or `GET /api/v1/analyses/a1/threads/t-new/stream`
- **THEN** the server answers `404 not_found` and creates no thread row

#### Scenario: Removed thread mutation routes return 404

- **WHEN** a client sends `PATCH`, `DELETE`, `POST .../restore`, or `POST .../purge` on `/api/v1/analyses/a1/threads/t1`
- **THEN** the server answers `404 not_found`
