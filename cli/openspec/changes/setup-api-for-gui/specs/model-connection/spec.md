## ADDED Requirements

### Requirement: A client lists the models of a direct connection before the write

`POST /api/v1/setup/connection/models` MUST take the body of `PUT /api/v1/setup/connection` without `model`, with the same field rules and the same form of the base URL. The server MUST list the models of that endpoint with that credential, and MUST write nothing: no config, no credential store, and no connection lock. The answer MUST have the shape of `GET /api/v1/models`.

#### Scenario: An Anthropic endpoint lists its models

- **WHEN** a client sends `{ provider: "anthropic", baseURL, credential: { kind: "key", key } }` for an Anthropic endpoint
- **THEN** the server reads `GET {baseURL}/models` page by page with `x-api-key` and `anthropic-version`
- **AND** it answers 200 with `models`: each model with its `id`, its `efforts`, and its `releasedAt`, newest first

#### Scenario: An OpenAI-compatible endpoint lists its models

- **WHEN** a client sends `{ provider: "openai", baseURL: "https://llm-gateway.example.com/v1", credential: { kind: "command", command: "company-cli token", scheme: "bearer" } }`
- **THEN** the server runs the command one time, reads `GET {baseURL}/models` with `Authorization: Bearer <token>`, and answers 200 with `models`

#### Scenario: A bad field is refused by name

- **WHEN** a client sends a `baseURL` with a query, or a key with a space
- **THEN** the server answers 400 `validation_error` whose `fieldErrors` names the field, as `PUT /api/v1/setup/connection` does, and sends no request

#### Scenario: An endpoint that gives no list names the reason

- **WHEN** the endpoint does not answer, refuses the credential, or lists no model
- **THEN** the server answers 200 with `models: null` and the `reason`, and the reason holds no text of the key

#### Scenario: A failed helper command is refused

- **WHEN** the helper command of the body exits with a code that is not 0
- **THEN** the server answers 400 `validation_error` with the reason that the write gives, and with no text that the command printed

#### Scenario: The listing writes nothing

- **GIVEN** a saved connection and a stored key
- **WHEN** a client lists the models of a different endpoint with a different key
- **THEN** `config.json` does not change, and a connection change that starts during the listing is not refused

### Requirement: The listing of a direct connection is bounded

`POST /api/v1/setup/connection/models` runs a helper command of the client and reaches a host of the client. Thus one listing MUST run at a time, and a second listing MUST get 409 `conflict` while one runs. A stop of the server MUST refuse a listing with 409 `conflict`, because a command that starts in a stop outlives the server. A boot MUST NOT refuse it. A stop MUST end the requests of a listing that runs. The server MUST read at most 8 MiB of one page, MUST keep at most 10,000 models, and MUST NOT follow a redirect.

#### Scenario: A second listing waits for no one

- **WHEN** a client lists the models while a different listing runs
- **THEN** the server answers 409 `conflict`, and a listing after the end of the first runs

#### Scenario: A stop refuses a listing

- **WHEN** a client lists the models while the server stops
- **THEN** the server answers 409 `conflict`, runs no command, and sends no request

#### Scenario: A page past the bound gives the reason

- **WHEN** a page of the answer of the endpoint is longer than 8 MiB
- **THEN** the server answers 200 with `models: null` and a reason that names the bound

#### Scenario: A redirect is not followed

- **WHEN** the endpoint answers the listing with a redirect
- **THEN** the server sends no request to the target of the redirect, and answers 200 with `models: null` and the status of the redirect as the reason
