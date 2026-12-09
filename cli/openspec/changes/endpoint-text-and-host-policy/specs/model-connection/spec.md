# Spec Delta

## ADDED Requirements

### Requirement: A route refuses a host of the client that no model endpoint uses

`PUT /api/v1/setup/connection`, `POST /api/v1/setup/connection/models`, `GET /api/v1/embedding-models`, and the `api-key` base URL of `PATCH /api/v1/settings` name a host that the server contacts. Before a helper command and a request, each MUST refuse a host that is, or resolves to, a link-local (`169.254.0.0/16`, `fe80::/10`, also with a zone), unspecified (`0.0.0.0/8`, `::`), multicast (`224.0.0.0/4`, `ff00::/8`), broadcast, reserved (`240.0.0.0/4`), or cloud metadata (`100.100.100.200`, `fd00:ec2::254`, `fd20:ce::254`) address. `localhost`, each `*.localhost` name, `127.0.0.1`, and `[::1]` MUST pass with no lookup (RFC 6761). A host that does not resolve, or that resolves to a value that is not an IP address, MUST be refused, except at the save of the settings, which sends no request. A base URL that does not parse, or that names no host, MUST be refused. An IPv4-mapped or `64:ff9b::/96` address MUST obey the IPv4 rule. The requirement covers the addresses of the resolution of the check: the request resolves the name again, and an answer that changes between the two resolutions is outside this requirement (the policy is defense in depth, because the same routes run a helper command of the client).

#### Scenario: An IP literal of each refused class is refused

- **WHEN** a client sends `PUT /api/v1/setup/connection` with a base URL whose host is `169.254.169.254`, `[fe80::1]`, `0.0.0.0`, `[::]`, `224.0.0.1`, `[ff02::1]`, `255.255.255.255`, `240.0.0.1`, `[::ffff:169.254.169.254]`, `100.100.100.200`, `[fd00:ec2::254]`, or `[fd20:ce::254]`
- **THEN** the server answers 400 `validation_error` with a reason that names the address and its class, also on the field `baseURL`, runs no helper command, sends no request, and writes nothing

#### Scenario: A name that resolves to a refused address is refused

- **GIVEN** a name `llm-gateway.example.com` that resolves to a public address and to `169.254.169.254`
- **WHEN** a client lists the models of that endpoint with `POST /api/v1/setup/connection/models`
- **THEN** the server answers 400 `validation_error` with a reason that names the host, the address, and its class, and sends no request

#### Scenario: A link-local address with a zone is refused, with a remedy

- **GIVEN** a name `gpu-box.local` that resolves to `192.168.1.20` and to `fe80::1%en0`
- **WHEN** a client lists the models of `http://gpu-box.local:11434/v1`
- **THEN** the server answers 400 `validation_error` with a reason that names `fe80::1%en0` and tells the person to write the IPv4 address of the machine in the base URL
- **AND** a refusal of `169.254.169.254` names no such remedy

#### Scenario: The settings refuse a refused embedding host

- **WHEN** a client sends `PATCH /api/v1/settings` with an `api-key` embedding whose `baseURL` host is `169.254.169.254`
- **THEN** the server answers 400 `validation_error` on the field `embedding`, writes no config, and starts no boot

#### Scenario: The settings save a name that does not resolve now

- **WHEN** a client sends `PATCH /api/v1/settings` with an `api-key` embedding whose `baseURL` name does not resolve, for example while offline
- **THEN** the server saves the settings, and the boot probe of the embedder reports the endpoint

#### Scenario: A loopback name passes with no lookup

- **GIVEN** a hosts file that maps `localhost` to `fe80::1%lo0` too
- **WHEN** a client lists the models of `http://localhost:11434/v1`
- **THEN** the host check passes

#### Scenario: The embedding listing refuses a refused address

- **WHEN** a client sends `GET /api/v1/embedding-models` with a `baseUrl` whose host resolves to a link-local address
- **THEN** the server answers 400 `validation_error` and sends no request

#### Scenario: Loopback and private endpoints stay permitted

- **WHEN** a client names `http://localhost:11434/v1`, `http://127.0.0.1:11434/v1`, `http://[::1]:8080/v1`, or `https://llm-gateway.example.com/v1` that resolves to `10.0.0.5`
- **THEN** the route sends its requests as before

#### Scenario: A name that does not resolve is refused

- **WHEN** the name of the host does not resolve, or its resolution takes more than 5 s, or the base URL is not a URL
- **THEN** the route answers 400 `validation_error` with the reason, runs no helper command, and sends no request

#### Scenario: A stop during the resolution refuses the change

- **WHEN** a stop of the server starts while `POST /api/v1/setup/connection/models` or `PUT /api/v1/setup/connection` resolves the host
- **THEN** the server answers 409 `conflict`, runs no command, and sends no request

### Requirement: Text of a model endpoint is clean after its reader

Each text that the cli takes from a model endpoint MUST be clean where its reader takes it. The error excerpt of the message ping holds no control character, no format character such as a bidi mark, and no line or paragraph separator. Each copy of the credential MUST be redacted, also a copy that a space or a character outside visible ASCII divides. A model id is a value that a request sends back, thus each listing MUST drop each id that is not printable ASCII: the listings of `inflexa setup`, of the cliproxy, of `GET /api/v1/models`, of `POST /api/v1/setup/connection/models`, and of `GET /api/v1/embedding-models`.

#### Scenario: An escape sequence in an error body does not reach the terminal

- **WHEN** the endpoint answers the message ping with an error body that holds `ESC [ 2 J`, a C1 control, and `U+202E`
- **THEN** the excerpt that setup prints holds none of these characters

#### Scenario: A listed model id that is not printable is dropped

- **WHEN** a `/models` listing of a direct endpoint, of the cliproxy, or of an embedding endpoint gives an id with an escape sequence or a bidi mark beside a clean id
- **THEN** the pre-fill, the model select, the model picker, the embedding model select, and the default model election use only the clean id, and the clean id is sent as it was listed

#### Scenario: A key that a control character divides is redacted

- **GIVEN** a credential `sk-test-123456`
- **WHEN** the endpoint answers the message ping with an error body that holds `sk-test-\u0000123456`, `sk-test-\u00a0123456`, or `sk-test- 123456`
- **THEN** the excerpt holds `<the credential>` and no part of the key


## MODIFIED Requirements

### Requirement: The direct-mode secret comes from the environment or the credential store

The CLI SHALL resolve the direct-connection API key from the environment, through the central
env module (`lib/env.ts`, the sole `process.env` reader), via a provider-parameterized resolver.
This env resolution is the DEFAULT credential source, used when the connection configures no explicit
`auth` block; a configured `auth` block (see "The direct connection may use a refreshing credential
source") takes precedence over it. A key that a client gives to the server goes into the credential
store. The `stored` kind of the `auth` block reads it there, and the environment is then not read. The resolution order SHALL be: `INFLEXA_MODEL_API_KEY` first (the
explicit override); when it is unset or empty, the provider-conventional variable derived from the
connection's configured `provider` — `ANTHROPIC_API_KEY` for provider `anthropic`, `OPENAI_API_KEY`
for every other provider. The key SHALL never be written to `config.json`, never appear in telemetry
or logs, and never be recorded in provenance — the provider-derived fallback READS an existing
environment secret, it never copies it. In `direct` mode a credential that resolves to nothing — from
neither a configured `auth` source nor the env chain — SHALL fail boot with an actionable error: for
the env path, naming both `INFLEXA_MODEL_API_KEY` and the provider-conventional variable that was
tried; for a configured source, naming that source. In `cliproxy` mode the existing proxy client key
discovery is unchanged and this resolution is not used. Boot SHALL NOT read the endpoint URL from the
environment; the endpoint remains configuration authored (or adopted) at setup — ecosystem endpoint
variables are read only for one-time setup detection (see "Setup detects and adopts ecosystem
provider environment").

The environment that this resolution reads SHALL be the environment of the local server process,
because the server boots the runtime and sends each chat request. A server that a client starts in
the background inherits the environment of that client. A client that runs later with a different
value does not change the key of a running server: a changed variable SHALL take effect only at the
next start of the server. The remedy of a refused environment key SHALL therefore name the restart of the server. The remedy of a refused stored key is a new write of the connection.

The key goes into a request header, as the token of each credential source does. The resolver SHALL remove the white space at the ends of the key, and SHALL refuse a key that then is empty or holds a character outside visible ASCII (`!` to `~`), with the name of its variable and no text of the key. A refused `INFLEXA_MODEL_API_KEY` SHALL NOT fall back to the provider variable. Setup, the boot, and the model listing SHALL report the refusal, and SHALL send no request with that key. The boot SHALL fail with the code `model_api_key_unusable`. The closed list of boot error codes holds it from `API_VERSION` 6.

#### Scenario: Explicit override wins over the provider variable

- **WHEN** the connection is `direct` with provider `anthropic`, no `auth` block, and BOTH
  `INFLEXA_MODEL_API_KEY` and `ANTHROPIC_API_KEY` are set
- **THEN** `INFLEXA_MODEL_API_KEY` is used and `ANTHROPIC_API_KEY` is ignored

#### Scenario: Provider-derived fallback resolves the key

- **WHEN** the connection is `direct` with provider `anthropic`, no `auth` block,
  `INFLEXA_MODEL_API_KEY` is unset, and `ANTHROPIC_API_KEY` is set (symmetrically: provider `openai`
  with `OPENAI_API_KEY` set)
- **THEN** the provider-conventional variable is used as the key, still read from the environment
  and never written to any persisted surface

#### Scenario: Missing key blocks a direct boot actionably

- **WHEN** the connection is `direct` with no `auth` block and neither `INFLEXA_MODEL_API_KEY` nor
  the provider's conventional variable is set
- **THEN** boot fails before any provisioning with an error naming both variables and the config
  path, and no chat request is attempted

#### Scenario: The key stays out of persisted surfaces

- **WHEN** a direct-mode session runs to completion, resolving its key from either variable
- **THEN** `config.json`, the telemetry stream, and the signed provenance document contain no API
  key material

#### Scenario: A key set after the server started does not reach it

- **GIVEN** a direct-mode server that a client started with no key in its environment, and a boot that failed for the missing key
- **WHEN** the user exports `INFLEXA_MODEL_API_KEY` in a new shell and runs a command
- **THEN** the running server keeps its failed boot, and the key takes effect when the server starts again from that shell

#### Scenario: A stored key needs no environment

- **GIVEN** a direct connection whose `auth` is `{ kind: "stored", scheme: "x-api-key" }`, and a key in the credential store
- **WHEN** the server boots with neither `INFLEXA_MODEL_API_KEY` nor the provider variable in its environment
- **THEN** the boot succeeds, each chat request carries the stored key, and `config.json` holds no key

#### Scenario: An empty override counts as unset

- **WHEN** the connection is `direct` with provider `anthropic`, no `auth` block, `INFLEXA_MODEL_API_KEY` is set to an empty value, and `ANTHROPIC_API_KEY` is set
- **THEN** `ANTHROPIC_API_KEY` is used as the key

#### Scenario: A key that a request header cannot carry is refused where it is read

- **GIVEN** a direct connection with no `auth` block, and an environment key with a line break, a space, or a letter outside ASCII inside it
- **WHEN** `inflexa setup` validates a model, the server boots, or a client lists the models of the connection
- **THEN** each one reports that the key of the named variable cannot go into a request header, holds no text of the key, and sends no request with the key

#### Scenario: A refused environment key fails the boot with its own code

- **GIVEN** a direct connection with no `auth` block, and an environment key with a space inside it
- **WHEN** the server boots
- **THEN** the phase is `failed`, the boot error has the code `model_api_key_unusable`, and the 503 of a route that needs the runtime names the variable and holds no text of the key

### Requirement: No request of a direct connection follows a redirect

Each request of the cli that carries a credential to a model endpoint MUST NOT follow a redirect, because `fetch` keeps a custom header such as `x-api-key` on a redirect to a different host. These are the requests: the probes of `PUT /api/v1/setup/connection`, the listing of `POST /api/v1/setup/connection/models`, the listing of `GET /api/v1/models`, the model check of `PUT /api/v1/agents/:role`, the context window probe, the probes and the listing of `inflexa setup`, and the listing of `GET /api/v1/embedding-models`, which carries the key of an embedding endpoint. A redirect reads as an endpoint that did not give the answer. Thus a write is refused and nothing is written, a listing fails with the status of the redirect, the embedding listing answers 200 with `models: null`, and a check is inconclusive. A base URL that redirects, also from `http` to `https`, must be written as its target. The chat requests of the harness are not in this requirement.

#### Scenario: A redirect of a write is not followed

- **GIVEN** an endpoint that answers each request with a redirect to a different host
- **WHEN** a client sends `PUT /api/v1/setup/connection` with a key for that endpoint
- **THEN** no request reaches the different host, the server answers 400 `validation_error`, and the credential store and `config.json` do not change

#### Scenario: A redirect of a model check is not followed

- **GIVEN** a saved direct Anthropic connection whose endpoint answers each request with a redirect to a different host
- **WHEN** a client sends `PUT /api/v1/agents/:role` with a model
- **THEN** no request reaches the different host, and the check of the model is inconclusive

#### Scenario: A redirect of the embedding listing is not followed

- **GIVEN** an endpoint on a loopback port that answers `GET /models` with 302 to a second loopback port
- **WHEN** a client sends `GET /api/v1/embedding-models` for that endpoint
- **THEN** the second port gets no request, and the server answers 200 with `models: null`
