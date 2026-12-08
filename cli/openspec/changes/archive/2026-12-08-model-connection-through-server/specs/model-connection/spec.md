# Spec Delta

## RENAMED Requirements

- FROM: `### Requirement: The direct-mode secret comes from the environment only`
- TO: `### Requirement: The direct-mode secret comes from the environment or the credential store`

## MODIFIED Requirements

### Requirement: The direct-mode secret comes from the environment or the credential store

The CLI SHALL resolve the direct-connection API key from the environment, through the central
env module (`lib/env.ts`, the sole `process.env` reader), via a provider-parameterized resolver.
This env resolution is the DEFAULT credential source, used when the connection configures no explicit
`auth` block; a configured `auth` block (see "The direct connection may use a refreshing credential
source") takes precedence over it. A key that a client gives to the server goes into the credential
store. The `stored` kind of the `auth` block reads it there, and the environment is then not read. The resolution order SHALL be: `INFLEXA_MODEL_API_KEY` first (the
explicit override); when it is unset, the provider-conventional variable derived from the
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

### Requirement: The direct connection may use a refreshing credential source

When configured, `models.connection.auth` SHALL supply the `direct` connection's wire credential as a
refreshing source that takes precedence over the environment key resolution. A `direct` connection MAY
omit it (the environment resolution then applies). The `auth` block SHALL be one of: `{ kind: "env"; var; scheme }` (read a token from a
named environment variable — e.g. a short-lived `ANTHROPIC_AUTH_TOKEN` bearer), or
`{ kind: "command"; command; scheme; format?; ttlMs? }` (run a command to mint a token), or
`{ kind: "stored"; scheme }` (read the key that a client stored: the macOS Keychain, else the `0600`
credentials file). The CLI SHALL resolve each into a cached credential source — an async supplier that yields the token, its
scheme, and an optional expiry — evaluated at the provider-construction site so the token is obtained
lazily and refreshed, never read once at boot. A command's stdout SHALL be parsed as either a raw
token (`format: "raw"`, the default — byte-for-byte Claude Code `apiKeyHelper` parity) or a
Kubernetes `ExecCredential` JSON (`format: "exec-credential"` — `apiVersion:
client.authentication.k8s.io/v1`, reading `status.token` and `status.expirationTimestamp`). A raw
command token that parses as a JWT (a decodable base64url payload carrying a numeric `exp` claim)
SHALL age off its self-described expiry: `expiresAt` is the EARLIER of the `exp` claim and
`now + ttlMs` when `ttlMs` is set, the `exp` claim alone when it is not — the earliest-wins rule
exists because `exp` is a hard fact while `ttlMs` is only a refresh cadence, and a helper that
serves cached tokens may hand out a token with far less remaining lifetime than any fixed TTL
assumes. The raw-token default TTL SHALL apply only when no `exp` claim is readable; a payload that
fails to decode or carries no numeric `exp` SHALL degrade to "no self-described expiry" (never an
error), and an `exp` already in the past SHALL still yield the credential (marked expired, so the
next resolution re-mints — a helper serving nearly-dead cached tokens degrades to per-request
minting, never a failure loop). This decode applies to `command`-kind raw tokens only; `env`-kind and `stored`-kind
tokens remain expiry-less (a fixed process environment cannot yield a fresh token, so expiry-driven
re-reads gain nothing). Refresh
SHALL honor the parsed expiry (minus a safety buffer), fall back to `ttlMs` for a raw token with no
expiry, and force-refresh reactively on an HTTP `401` followed by a single retry. The token SHALL be
sent on the wire as `x-api-key` (scheme `x-api-key`) or `Authorization: Bearer` (scheme `bearer`),
injected through the harness provider's `fetch` seam. The token value SHALL never be written to
`config.json`, telemetry, logs, or provenance — the `auth` block persists only the variable name /
command string / scheme, and the `stored` kind persists no key. The command invocation SHALL be wrapped so a spawn or parse failure surfaces
as an actionable error, never an uncaught throw. The output of a command SHALL be
bounded: a stdout of more than 64 KiB, or a stderr of more than 1 MiB, SHALL end the command and fail
the source. Of the stderr, the first 64 KiB are kept for the message of a failure. No read of a pipe
of the command SHALL outlive the call that runs it.

#### Scenario: An env bearer token is sent as Authorization: Bearer

- **WHEN** `auth` is `{ kind: "env", var: "ANTHROPIC_AUTH_TOKEN", scheme: "bearer" }` over the
  anthropic protocol and the variable holds a token
- **THEN** the request to `{baseURL}/messages` carries `Authorization: Bearer <token>` and no
  `x-api-key` header, and the token appears in no persisted surface

#### Scenario: A credential command mints and caches a token

- **WHEN** `auth` is `{ kind: "command", command, scheme: "bearer" }` and the command prints a raw
  token
- **THEN** the command is run to obtain the token, the token is cached and reused across requests,
  and the command is re-run only on refresh — not per request

#### Scenario: ExecCredential expiry drives refresh

- **WHEN** the command emits `ExecCredential` JSON with a `status.expirationTimestamp` in the near
  future
- **THEN** the token is reused until the expiry (minus buffer), after which the command is re-run to
  obtain a fresh token

#### Scenario: A raw JWT ages off its own exp claim

- **WHEN** the command prints a raw JWT whose payload carries `exp` 90 seconds from now, and no
  `ttlMs` is configured
- **THEN** the credential's expiry is the `exp` claim (not the raw-token default TTL), so the token
  is re-minted before the JWT actually dies rather than being held for the full default window

#### Scenario: Earliest of exp and ttlMs wins

- **WHEN** the command prints a raw JWT with `exp` an hour away and `ttlMs` is configured to five
  minutes
- **THEN** the credential expires by `ttlMs` (the earlier bound) — and were `exp` the nearer one,
  it would win instead; the configured cadence can only shorten the hold, never extend it past `exp`

#### Scenario: An undecodable payload degrades to the default TTL

- **WHEN** the command prints a raw token that starts like a JWT but whose payload does not decode
  to JSON with a numeric `exp`
- **THEN** the token is treated exactly as an opaque raw token (the default TTL applies) and no
  error is raised

#### Scenario: A 401 forces a refresh and one retry

- **WHEN** a request returns HTTP 401 with a cached credential
- **THEN** the source force-refreshes the token and the request is retried once with the new token

#### Scenario: A configured source overrides the environment key

- **WHEN** an `auth` block is configured AND `INFLEXA_MODEL_API_KEY` is also set
- **THEN** the `auth` source supplies the credential and the env key is not consulted

#### Scenario: A stdout past its bound fails the command

- **WHEN** a helper command prints more than 64 KiB on its standard output, with or without a limit
- **THEN** the source ends the command and fails with `command_output_too_large` for `stdout` and the bound of 64 KiB

#### Scenario: A long stderr does not fail the command

- **WHEN** a helper command prints more than 64 KiB and at most 1 MiB on its standard error, then its token, and exits 0
- **THEN** the source gives exactly that token

#### Scenario: An endless stderr fails the command

- **WHEN** a helper command prints on its standard error without end, with or without a limit
- **THEN** the source ends the command and fails with `command_output_too_large` for `stderr` and the bound of 1 MiB, before the limit

#### Scenario: No read outlives the call

- **WHEN** a child of a helper command outlives the shell and holds its pipes, and the call ends at a bound or at the limit
- **THEN** the call closes each pipe at its return, and the next write of the child fails
- **AND** the call sends no signal to the command after its return

#### Scenario: A failed helper command puts no output into a log

- **WHEN** a helper command prints its token on its standard error and exits with a code that is not 0, or prints output that is not valid ExecCredential JSON
- **THEN** the log line of a named credential and the error of a chat request give the exit code or the kind of the failure, and no text that the command printed

#### Scenario: A stored key is read from the credential store

- **WHEN** `auth` is `{ kind: "stored", scheme: "bearer" }` and the credential store holds a key for the model connection
- **THEN** each request carries `Authorization: Bearer <key>`, and a `401` reads the store again before the one retry

#### Scenario: No stored key fails with the source named

- **WHEN** `auth` is `{ kind: "stored", scheme: "x-api-key" }` and the credential store holds no key for the model connection
- **THEN** the credential resolution fails with an error that names the credential store, and no request carries an empty key

## ADDED Requirements

### Requirement: A client writes a direct connection through the server

`PUT /api/v1/setup/connection` MUST write a direct connection: `provider`, `baseURL`, `protocol?`, `model`, and a `credential` that is a key (`{ kind: "key", key, scheme? }`) or a helper command (`{ kind: "command", command, scheme, format?, ttlMs? }`). The server MUST probe the credential and the model first, and MUST write nothing when a probe does not pass. The key MUST go only into the credential store. A write on the endpoint of the saved connection (the same provider, the same base URL with no trailing slash, and the same protocol, where an absent protocol is the implied one) MUST keep the fields of the connection that it does not set and the pin of each agent, and the model MUST pin only an agent with no pin. A write on a new endpoint MUST pin each agent to the model. A write that succeeds MUST start a boot attempt, or, in `ready`, a restart when the saved `models` block changed or an earlier change did not reach the runtime. The helper command of a write MUST stop after 60 s, and the limit MUST cover the reads of its output. The store MUST keep the endpoint with the key, and a runtime MUST read the stored key only when it names the endpoint of its boot, because the store holds one key. A key or a minted token that an HTTP header cannot carry MUST be refused before the first request, with no text of it in an answer or a log.

#### Scenario: A key is stored after the probes pass

- **WHEN** a client sends a key, a new endpoint, and a model, and the credential probe and the model ping pass
- **THEN** the server stores the key in the credential store, pins the model for each agent, and answers 200 with the `ConnectionSetup` of the setup status and `restarting`
- **AND** `auth` is `{ kind: "stored", scheme }`. An absent `scheme` is `x-api-key` for the `anthropic` protocol, else `bearer`

#### Scenario: A helper command goes through the same route

- **WHEN** a client sends `{ kind: "command", command: "my-helper", scheme: "bearer" }` and the probes pass
- **THEN** the server writes `auth: { kind: "command", command: "my-helper", scheme: "bearer" }` and pins the model

#### Scenario: A rejected credential writes nothing

- **WHEN** the endpoint rejects the credential, does not answer, gives an inconclusive status, or does not validate the model
- **THEN** the server answers 400 `validation_error` with the reason, the config and the credential store do not change, and the reason holds no key

#### Scenario: A key that a header cannot carry is refused with no text of it

- **WHEN** a client sends a key with a line break, a space, or a character that is not ASCII, or a helper command prints a token with such a character inside it
- **THEN** the server answers 400 `validation_error` before the first request to the endpoint, and the answer holds no text of the key or the token

#### Scenario: The base URL is saved in its URL form

- **WHEN** a client sends a base URL with a host or a path that is not ASCII, an upper-case host, a default port, or a trailing slash
- **THEN** the server probes and saves its `URL` form with no trailing slash, and the stored key holds the same form
- **AND** a base URL with white space, a control character, a user name, a password, a query, or a fragment gives 400 `validation_error` and changes nothing

#### Scenario: A failed helper command gives no output in the answer

- **WHEN** the helper command of a write exits with a code that is not 0, or prints output that is not valid ExecCredential JSON
- **THEN** the server answers 400 `validation_error` with the exit code or the kind of the failure, and with no text that the command printed

#### Scenario: A helper command that prints past the bound is refused

- **WHEN** the helper command of a write prints more than 64 KiB on its standard output
- **THEN** the server ends the command and answers 400 `validation_error` that names the bound, with no text of the output

#### Scenario: A helper command that leaves a child stops at the limit

- **WHEN** the helper command of a write exits, and a child that it started keeps its output open past 60 s
- **THEN** the write stops at the limit and answers 400 `validation_error`

#### Scenario: A write that drops the stored key removes it

- **GIVEN** a direct connection with a stored key
- **WHEN** a client writes a helper command through the route, or a provider sign-in succeeds
- **THEN** the credential store holds no key for the model connection after the write

#### Scenario: A change during a boot is refused

- **WHEN** a client sends `PUT /api/v1/setup/connection` while the phase is `starting` or the server stops, or a boot or a stop starts while its probes run
- **THEN** the server answers 409 `conflict` and changes nothing, because the boot reads the connection and a stop starts no successor

#### Scenario: A change in ready applies through a restart

- **GIVEN** a server in `ready`
- **WHEN** a client writes a direct connection whose probes pass
- **THEN** the server writes it, starts its restart in the mode `drain`, and answers 200 with `restarting: true`
- **AND** the client waits on `GET /api/v1/server` until the successor boots on the new connection

#### Scenario: A new key for the same connection needs no restart

- **GIVEN** a server in `ready` on a direct connection with a stored key, a `contextWindow`, and a pin of one agent to a different model
- **WHEN** a client writes a new key with the same provider, endpoint, protocol, scheme, and model
- **THEN** the server stores the key, the `models` block of `config.json` does not change, the server answers 200 with `restarting: false`, and the next request that the endpoint refuses reads the new key

#### Scenario: A write form of the same endpoint keeps the connection

- **GIVEN** a saved direct connection with `baseURL` `https://gw.example/v1`, no `protocol`, provider `anthropic`, a `contextWindow`, and a pin of each agent
- **WHEN** a client writes `https://gw.example/v1/`, or `protocol: "anthropic"`, with a new key
- **THEN** the `models` block keeps its base URL, its `contextWindow`, and each pin, and a `ready` server does not restart

#### Scenario: A runtime on the old endpoint reads no key of a new endpoint

- **GIVEN** a server in `ready` on endpoint A with a stored key
- **WHEN** a client writes a key for endpoint B, and endpoint A refuses a request of the runtime before the restart ends
- **THEN** the runtime reads no stored key, also while the write of endpoint B runs, and no request to endpoint A carries the key of endpoint B

#### Scenario: A change that did not reach the runtime restarts at the next change

- **GIVEN** a server in `ready`, and a change of the connection that the config holds and that no restart applied, because the restart did not start or a sign-in failed after its record
- **WHEN** a client writes a change that leaves the saved `models` block the same
- **THEN** the server restarts in the mode `drain`, and answers with `restarting: true`

#### Scenario: A refused stored key names the write as its remedy

- **WHEN** the endpoint refuses the stored key of a direct connection during a turn
- **THEN** the remedy of the turn tells the person to give a new key in the settings of the AI connection, and names no terminal command

#### Scenario: The key stays out of each persisted surface and each answer

- **WHEN** a client stores a key through the route
- **THEN** the key is in no answer, no log line, and no field of `config.json`

### Requirement: A client signs in to a provider through the server

`POST /api/v1/setup/connection/sign-in` with `{ provider: "claude" | "openai" }` MUST start the CLIProxyAPI login of that provider. The SSE answer MUST give `authorize` with the authorization URL and the callback URL first, then `signed_in` or `failed`. A login that succeeds MUST record the cliproxy connection with the provider of the account, and start a boot attempt, or, in `ready`, a restart when the saved `models` block changed or an earlier change did not reach the runtime. The `signed_in` frame MUST say if a restart runs. One connection change MUST run at a time.

#### Scenario: A sign-in gives the URL, then the outcome

- **WHEN** a client starts the sign-in for `claude`, and the person completes the login in a browser
- **THEN** the stream gives `authorize` with the URL and the loopback callback URL, then `signed_in` with `restarting`, and `models.connection` is `{ mode: "cliproxy", provider: "anthropic" }`

#### Scenario: A sign-in keeps the fields of a cliproxy connection

- **GIVEN** a cliproxy connection with `requestTimeoutMs`
- **WHEN** a provider sign-in succeeds
- **THEN** `models.connection` keeps `requestTimeoutMs`, because each cliproxy connection reaches the same local proxy

#### Scenario: A sign-in finishes the connection step

- **GIVEN** a server in `setup_required` with `connection` missing
- **WHEN** the sign-in stream gives `signed_in`
- **THEN** the server starts a boot attempt, and the gate finds the provider credential

#### Scenario: A sign-in during a boot is refused

- **WHEN** a client starts a sign-in while the phase is `starting` or the server stops
- **THEN** the server answers 409 `conflict` as a JSON body and starts no login

#### Scenario: A sign-in from a direct connection drops the direct model pins

- **GIVEN** a direct connection that pins each agent to its model
- **WHEN** a provider sign-in succeeds
- **THEN** `models.agents` holds no pin, and the boot elects the default model of the proxy

#### Scenario: A second change waits for no one

- **WHEN** a client starts a sign-in or writes a direct connection while a sign-in runs
- **THEN** the server answers 409 `conflict` as a JSON body and changes nothing

#### Scenario: A login that the proxy restart fails

- **GIVEN** a running proxy container
- **WHEN** the login succeeds and the restart of the proxy fails
- **THEN** the stream gives `failed` with the reason of the restart, the connection stays recorded, and the server starts no boot attempt

#### Scenario: A client that goes away stops the login

- **WHEN** the client closes the stream before the login ends
- **THEN** the server stops the login container, and a new sign-in can start

#### Scenario: A failed login reports its reason

- **WHEN** the login container exits with a code that is not 0
- **THEN** the stream gives `failed` with the reason and the tail of the output of the container, and the connection does not change

#### Scenario: No container engine refuses before the stream

- **WHEN** a client starts a sign-in and no container engine is ready
- **THEN** the server answers 503 `unavailable` as a JSON body with the reason of the engine

### Requirement: A client delivers a pasted callback through the server

`POST /api/v1/setup/connection/sign-in/callback` with `{ url }` MUST deliver the callback URL to the loopback port of the login that runs, on the machine of the server. The server MUST refuse each URL whose host is not a loopback name (`localhost`, `127.0.0.1`, or `[::1]`), or whose port is not the callback port of the running login. A browser on a different computer cannot reach that port, thus the client gives the URL that the browser failed to load.

#### Scenario: A pasted callback completes the login

- **GIVEN** a sign-in of `claude` that waits for its callback
- **WHEN** a client sends the URL that the browser failed to load
- **THEN** the server delivers it to the callback port, and the sign-in stream gives `signed_in`

#### Scenario: A callback with no login is refused

- **WHEN** a client sends a callback while no sign-in runs
- **THEN** the server answers 409 `conflict` and sends no request

#### Scenario: A callback to a different port is refused

- **WHEN** a client sends a URL whose host or port is not the callback of the running login
- **THEN** the server answers 400 `validation_error` and sends no request

#### Scenario: A callback that the login does not take is refused

- **WHEN** a client sends a good callback URL, and nothing answers on the callback port
- **THEN** the server answers 409 `conflict` with the reason
