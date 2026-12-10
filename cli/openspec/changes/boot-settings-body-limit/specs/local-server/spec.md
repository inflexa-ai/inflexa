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

The recent-file read `GET /api/v1/fs/recents` is the one list with no page. It takes `limit` in place of `page` and `perPage`, and it gives `{entries}` only, as its own requirement states.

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

## ADDED Requirements

### Requirement: A JSON body has a byte limit

A route that reads a JSON body MUST refuse a body above its byte limit with 413 `body_too_large` before it parses the body, and the route MUST make no change. The server MUST stop the read at the limit, also for a body with no `Content-Length`. The limit of each route is 1 MiB. A route that must take more states its own limit:

- A customization route that writes the content of a file takes six times the largest file of the store, and 1 MiB more.
- A route that takes a list of input paths takes 16 MiB, because the input set of an analysis has no count limit.

#### Scenario: A body above the limit

- **WHEN** a client sends `POST /api/v1/projects` with a body of 1 MiB and one byte
- **THEN** the server answers 413 with the error `body_too_large`, and no project exists

#### Scenario: A body at the limit

- **WHEN** a client sends a JSON body of exactly 1 MiB to a route with the default limit
- **THEN** the route reads the body

#### Scenario: A body with no length

- **WHEN** a client sends a body above the limit in chunks, with no `Content-Length`
- **THEN** the server answers 413 with the error `body_too_large`, and it reads no more than the limit and one chunk

#### Scenario: A file at the limit of the store

- **WHEN** a client sends the content of an agent file, an agent prompt, a skill file, or a template file at the limit of the store, in which each character is a control character
- **THEN** the route saves the file

#### Scenario: A large input set

- **WHEN** a client sends `POST /api/v1/analyses` with an input set whose body is larger than 1 MiB
- **THEN** the route reads the body
