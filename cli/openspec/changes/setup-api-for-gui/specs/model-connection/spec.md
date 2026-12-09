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

`POST /api/v1/setup/connection/models` runs a helper command of the client and reaches a host of the client. Thus one listing MUST run at a time, and a second listing MUST get 409 `conflict` while one runs. A stop of the server MUST refuse a listing with 409 `conflict`, because a command that starts in a stop outlives the server. A boot MUST NOT refuse it. A stop MUST end the requests of a listing that runs. The listing MUST have the bounds of the listing of `GET /api/v1/models`: at most 8 MiB of one page, at most 10,000 models, and no redirect.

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

### Requirement: No request of a direct connection follows a redirect

Each request of the cli that carries the credential of a direct connection to its endpoint MUST NOT follow a redirect, because `fetch` keeps a custom header such as `x-api-key` on a redirect to a different host. These are the requests: the probes of `PUT /api/v1/setup/connection`, the listing of `POST /api/v1/setup/connection/models`, the listing of `GET /api/v1/models`, the model check of `PUT /api/v1/agents/:role`, the context window probe, and the probes and the listing of `inflexa setup`. A redirect reads as an endpoint that did not give the answer. Thus a write is refused and nothing is written, a listing fails with the status of the redirect, and a check is inconclusive. A base URL that redirects, also from `http` to `https`, must be written as its target. The chat requests of the harness are not in this requirement.

#### Scenario: A redirect of a write is not followed

- **GIVEN** an endpoint that answers each request with a redirect to a different host
- **WHEN** a client sends `PUT /api/v1/setup/connection` with a key for that endpoint
- **THEN** no request reaches the different host, the server answers 400 `validation_error`, and the credential store and `config.json` do not change

#### Scenario: A redirect of a model check is not followed

- **GIVEN** a saved direct Anthropic connection whose endpoint answers each request with a redirect to a different host
- **WHEN** a client sends `PUT /api/v1/agents/:role` with a model
- **THEN** no request reaches the different host, and the check of the model is inconclusive

### Requirement: A failed listing names its request

When the listing of `GET /api/v1/models` or of `POST /api/v1/setup/connection/models` fails after its request to the endpoint, the answer MUST give `request` beside `reason`: the `method`, the `path` of the URL with no query, and the HTTP `status`, or `null` when no status came. A failure before the request MUST give `request` `null`.

#### Scenario: The endpoint refuses the key

- **WHEN** the endpoint answers `GET /v1/models` with 401
- **THEN** the answer is `{ models: null, reason, request: { method: "GET", path: "/v1/models", status: 401 } }`

#### Scenario: The endpoint does not answer

- **WHEN** the connection to the endpoint fails
- **THEN** `request` gives the method and the path, and `status` `null`
