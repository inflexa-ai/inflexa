## ADDED Requirements

### Requirement: The server gives what Inflexa knows about the person

`GET /api/v1/about-me` MUST give one page of the `about-me` view of the memory for the local person, `{ preferences, nextCursor }`, the newest first. Each preference MUST have only `id`, `text`, `source` (`stated` or `observed`), and `at`.

#### Scenario: A person with preferences

- **GIVEN** a preference that the person stated in a chat, and one that Inflexa observed
- **WHEN** a client reads `GET /api/v1/about-me`
- **THEN** the body holds each one with its four fields, and nothing names the chat

#### Scenario: Nothing learned

- **WHEN** Inflexa knows nothing about the person
- **THEN** the answer is `{ "preferences": [], "nextCursor": null }`

### Requirement: What Inflexa knows about the person comes in pages

`GET /api/v1/about-me` MUST take these query values:

- `limit`: the count of preferences, 50 by default. A value above 200 gives 200, and a value that is not a positive integer gives the default.
- `cursor`: the `nextCursor` of the page before. A cursor that the harness refuses MUST get 400 `validation_error`.

The route needs the runtime, thus it MUST answer 503 `unavailable` before the phase is `ready`.

#### Scenario: The next page

- **GIVEN** more preferences than `limit`
- **WHEN** a client sends `nextCursor` as `cursor`
- **THEN** the answer gives the preferences after the first page

#### Scenario: A bad cursor

- **WHEN** a client reads with `cursor=not-a-cursor`
- **THEN** the server answers 400 `validation_error`

#### Scenario: The runtime is not ready

- **WHEN** a client reads before the phase is `ready`
- **THEN** the server answers 503 `unavailable`
