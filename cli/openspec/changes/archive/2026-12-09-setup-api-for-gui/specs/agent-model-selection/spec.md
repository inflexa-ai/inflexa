## ADDED Requirements

### Requirement: The listing of the shared connection is bounded

The listing of `GET /api/v1/models` MUST read at most 8 MiB of one page. A longer page MUST fail the listing with a reason that names the bound. The listing MUST keep at most 10,000 models, also when the endpoint reports more pages, and it MUST parse only the first 10,000 entries of a page. A `last_id` that is longer than 1024 characters, or that a URL cannot encode, MUST end the listing with the models read so far. It MUST NOT follow a redirect, because a redirect sends the credential to a host that the configuration does not name. A redirect MUST fail the listing with its status as the reason. A body that breaks before its end MUST fail the listing as an endpoint that did not answer, and a timeout MUST fail it as a timeout. A configured `baseURL` that is not an `http` or `https` URL MUST fail the listing as an endpoint that did not answer, and MUST NOT fail the route. Its `request.path` MUST then be `/models`, because the text can hold a password.

#### Scenario: A page past the bound

- **WHEN** a page of the listing is longer than 8 MiB
- **THEN** `GET /api/v1/models` answers 200 with `models: null` and a reason that names the bound

#### Scenario: A redirect of the endpoint

- **WHEN** the endpoint answers the listing with a redirect
- **THEN** the server sends no request to the target, and answers 200 with `models: null` and the status of the redirect as the reason

#### Scenario: A body that breaks

- **WHEN** the body of a page breaks after its first bytes, before the timeout
- **THEN** the answer gives `models: null` and the reason of an endpoint that did not answer, not a listing with no models

#### Scenario: A cursor that a URL cannot encode

- **WHEN** a page of the direct Anthropic listing reports `has_more` with a `last_id` that holds a lone surrogate
- **THEN** the listing gives the models of the pages that it read, and sends no next request

#### Scenario: A base URL that is not a URL

- **GIVEN** a saved direct connection whose `baseURL` is not a URL
- **WHEN** a client sends `GET /api/v1/models`
- **THEN** the server answers 200 with `models: null` and the reason of an endpoint that did not answer
