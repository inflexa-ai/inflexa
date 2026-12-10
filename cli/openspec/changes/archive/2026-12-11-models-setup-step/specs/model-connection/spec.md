## MODIFIED Requirements

### Requirement: Setup offers the connection choice and records the provider fact

`inflexa setup` SHALL let the user choose the connection mode. The CLIProxy path keeps the
current provisioning flow (container, config generation, provider OAuth login) and SHALL record
the connection provider slug in config from the authenticated account kind at login time (the
account-kind→slug mapping lives only in setup, where the kind is a known fact); re-authentication
SHALL rewrite it. The direct path SHALL collect the endpoint (and provider, and optional
protocol), write the `models.connection` block, instruct the user to export
`INFLEXA_MODEL_API_KEY`, and SHALL NOT provision the proxy container. Postgres provisioning is
mode-independent and unchanged.

Interactive direct setup SHALL also collect the model id — direct mode has no auto-resolve, so a
connection without one cannot boot. The prompt SHALL pre-fill from a three-tier precedence: the
endpoint's ranked `/models` listing when it answered 2xx; else a provider-conventional default from
a small declared table keyed by the provider SLUG (not the protocol — an openai-compatible endpoint
routinely serves models outside the slug's family) covering only the major providers; else plain
free text with no guess. The conventional default SHALL be an editable pre-fill only — never
silently written — and the confirmed id SHALL be validated with the same protocol-shaped
`max_tokens: 1` request the credential probe uses whenever a credential is at hand (the probe's
minted token, else the static env key; absent both the pick persists unvalidated — boot and first
chat remain the gate): a definite model-not-found re-prompts with the
endpoint's error body shown (endpoints often name their served ids there), an ambiguous outcome
offers to save anyway, and a pass persists the id to `models.agents.<agent>` for BOTH user-facing
agents. Under batch resolution (`--yes`, or any non-TTY run), the direct path SHALL instead
REQUIRE a model answer (`--model` / `connection.model`): setup SHALL fail during upfront
validation — before any mutation — when it is absent, so a provisioned client never boots into
`model_required`. An answered id SHALL be validated with the same request when validation is
enabled, and must PASS: a definite model-not-found, an auth rejection, an unreachable endpoint,
or an outcome the validation cannot classify all FAIL the run with the endpoint's answer shown —
batch has no save-anyway confirm, so ambiguity fails hard, and `--no-validate` (which persists
the id unvalidated) is the deliberate escape. The batch model validation SHALL run BEFORE the
`models.connection` block is written: a rejected answer leaves `config.json` untouched, so a
failed provision never strands a connection without a model — the `model_required` boot the
model requirement exists to prevent. A persisted answer lands on BOTH user-facing agents.

After the CLIProxy login, once the provisioned proxy is answering (setup runs no credential
probe — that is the launch gate's), interactive setup SHALL present a default-model
selection: a preselected **Auto** row labeled with the currently elected model
(`default-model-election`), followed by the connection-family models from the proxy's `/models`
list, accessibility-checked via bounded-concurrency `count_tokens` requests — only a definite
`not_found_error` excludes a model from the list; an inconclusive check keeps it listed.
When the proxy listing is unavailable — a down or not-yet-answering proxy — or nothing it lists is
servable, interactive setup SHALL offer free-text manual entry with **Auto** as the blank default
rather than skipping the step, SHALL first state which of the two happened (an unanswered listing
leaves the account's models unknown; a listing whose every model is inaccessible leaves Auto with
nothing to elect), and SHALL persist an entered id to BOTH user-facing agents. An entered id SHALL
be accessibility-checked with the SAME `count_tokens` request the list uses whenever the proxy
answered the listing — a definite `not_found_error` is rejected with a warning that keeps Auto, an
inconclusive check persists — and SHALL be accepted unchecked when the listing itself was
unavailable, since that check can then only time out into the same persist. DECLINING the prompt —
blank, or cancelled — SHALL accept Auto and let setup finish successfully: this step is appended to
work that has already succeeded and SHALL never fail the command. A non-TTY skips it entirely
(Auto semantics).
Accepting Auto SHALL save Auto (`null`, `agent-model-selection`) for each agent with no choice, and SHALL keep each
saved model: a person who runs the setup again for a different setting keeps the models. A rejected id, a skipped step,
and a proxy with no client key SHALL do the same. A failed save SHALL only warn in an interactive run, and it SHALL fail a batch run, thus the setup step `models` is complete after a cliproxy setup.
Explicitly choosing a model SHALL persist it to `models.agents.<agent>` for BOTH user-facing
agents (a deliberate pin). The flow SHALL contain no hardcoded model ids, with ONE declared
exception: the provider-conventional default table above, which exists solely as a pre-fill for
direct setups whose endpoint serves no listing, is confirmed by the user and validated before any
write, and carries a comment naming its rot risk (a stale entry costs one failed validation and
one edit at setup — never a persisted broken config). Under batch resolution, setup SHALL NOT
present the selection: without a model answer it accepts Auto; with one, the
id persists to BOTH agents without any prompt, checked via the accessibility route when the
provisioned proxy answers — only a definite not-found fails the run; an inconclusive check
proceeds, because the accessibility check is opportunistic (a pre-staged proxy has no credential
loaded, so inconclusive must not fail a legitimate pre-stage) — the strict pass-or-fail contract
applies to the direct-endpoint validation above.

#### Scenario: CLIProxy setup records the provider from the login

- **WHEN** the user runs setup and authenticates the `claude` account kind
- **THEN** config records connection mode cliproxy with provider `anthropic`, written by setup —
  not derived from any model id

#### Scenario: Direct setup skips the proxy entirely

- **WHEN** the user chooses the direct path with an endpoint and provider
- **THEN** the `models.connection` block is written, no proxy container is provisioned or
  required for chat, and setup still provisions Postgres

#### Scenario: Direct setup collects and validates the model id

- **WHEN** the user completes the interactive direct path against an endpoint whose `/models`
  answered 2xx
- **THEN** the model prompt pre-fills from the ranked listing, the confirmed id is validated with a
  `max_tokens: 1` request, and on a pass `models.agents.conversation` and `models.agents.sandbox`
  are both written to it

#### Scenario: A conventional default pre-fills when the listing is unavailable

- **WHEN** the direct endpoint 404s `/models` and the configured provider slug has a
  conventional-default entry
- **THEN** the model prompt pre-fills with that default as editable text, nothing is written until
  the user confirms, and a provider slug without an entry yields an empty free-text prompt instead

#### Scenario: A definite model-not-found re-prompts with the endpoint's error

- **WHEN** the confirmed model id draws a definite model-not-found from the validation request
- **THEN** setup re-prompts for the id showing the endpoint's error body (which may name the served
  ids), and nothing is persisted for the rejected id

#### Scenario: Accepting Auto keeps the default adaptive

- **WHEN** the user accepts the preselected Auto row (labeled with the elected model)
- **THEN** each agent with no choice gets the saved choice Auto, each saved model stays, and later launches elect the
  model of an Auto agent from the live list

#### Scenario: An explicit setup pick pins both agents

- **WHEN** the user selects a specific model instead of Auto
- **THEN** `models.agents.conversation` and `models.agents.sandbox` are both written to that id

#### Scenario: The selection list hides only definitely inaccessible models

- **WHEN** one listed model answers the accessibility check with `not_found_error` and another's
  check times out
- **THEN** the 404ing model is excluded from the list and the timed-out one remains listed

#### Scenario: An unavailable listing offers manual entry with Auto default

- **WHEN** interactive cliproxy setup reaches the default-model step but the proxy listing is
  unavailable (or nothing it lists is servable)
- **THEN** setup states which of the two happened and offers a free-text model-id prompt with Auto
  as the blank default; leaving it blank saves Auto for each agent with no choice, entering an id the account can
  serve pins both agents, and a definite `not_found_error` id is rejected with a warning that keeps
  Auto

#### Scenario: A model id typed against an unanswered listing is taken at its word

- **WHEN** the proxy never answered `/models` and the user types an id at the manual-entry prompt
- **THEN** setup pins both agents to it without a further accessibility round-trip, which against an
  unanswered proxy could only time out into the same result

#### Scenario: Declining the manual-entry prompt still completes setup

- **WHEN** the user cancels the manual-entry prompt instead of typing an id
- **THEN** each agent with no choice gets Auto, and setup finishes successfully —
  an optional step never fails a setup whose real work has already succeeded

#### Scenario: Batch cliproxy without a model answer stays adaptive

- **WHEN** `setup --yes` runs in cliproxy mode with no model answer
- **THEN** no model prompt is shown, each agent with no choice gets Auto, and each saved model stays

#### Scenario: Batch direct without a model answer fails upfront

- **WHEN** `setup --yes --connection direct` runs with the endpoint and provider answered but no
  model answer
- **THEN** setup fails before any mutation with an error naming `--model` and `connection.model`

#### Scenario: A batch model answer pins both agents

- **WHEN** `setup --yes` runs with `--model <id>` in either connection mode
- **THEN** `models.agents.conversation` and `models.agents.sandbox` are both written to it without
  any prompt

#### Scenario: A rejected batch model answer leaves no partial connection

- **WHEN** `setup --yes --connection direct --base-url … --provider … --model bad-id` runs with
  validation on and the endpoint definitively rejects the model
- **THEN** setup exits non-zero showing the rejection, and `config.json` contains neither a
  `models.connection` block nor any `models.agents` entry from this run

#### Scenario: A definite cliproxy pin rejection fails the batch run

- **WHEN** `setup --yes --model <id>` runs in cliproxy mode, the provisioned proxy answers, and
  the accessibility check returns a definite not-found for the id
- **THEN** setup exits non-zero naming the model, while an inconclusive check on the same run
  proceeds and pins the id

### Requirement: A client writes a direct connection through the server

`PUT /api/v1/setup/connection` MUST write a direct connection: `provider`, `baseURL`, `protocol?`, `model?`, and a `credential` that is a key (`{ kind: "key", key, scheme? }`) or a helper command (`{ kind: "command", command, scheme, format?, ttlMs? }`). The server MUST probe the credential and the model first, and MUST write nothing when a probe does not pass. With no `model`, a listing of the endpoint that gives models passes, when a ping of the first listed model proves the credential. The ping is necessary because some endpoints list their models for any key. Only a ping that passes proves it. A ping that gets a 401 or no answer, also after the client went away, MUST refuse the write. Each other answer proves nothing, also a 403, which can refuse only that model, and an answer that the model does not exist, which can come before the read of the credential. Then, and when the endpoint gives no such listing, the answer MUST be 400 `validation_error` with a field error on `model`, thus the client asks for a model, whose own ping decides. The key MUST go only into the credential store. A write on the endpoint of the saved connection (the same provider, the same base URL with no trailing slash, and the same protocol, where an absent protocol is the implied one) MUST keep the fields of the connection that it does not set and the pin of each agent, and the model MUST pin only an agent with no pin. A write on a new endpoint MUST pin each agent to the model, or with no `model` MUST drop the choice of each agent. The setup step `models` is then missing (`server-setup`), but not when `harness.model` gives each agent its choice: that setting holds for each connection, and no route writes it. A write that succeeds MUST start a boot attempt, or, in `ready`, a restart when the saved `models` block changed or an earlier change did not reach the runtime. The helper command of a write MUST stop after 60 s, and the limit MUST cover the reads of its output. The store MUST keep the endpoint with the key, and a runtime MUST read the stored key only when it names the endpoint of its boot, because the store holds one key. A key or a minted token that an HTTP header cannot carry MUST be refused before the first request, with no text of it in an answer or a log.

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

#### Scenario: A write with no model waits for the choice of the models

- **GIVEN** a server in `setup_required` with a direct connection that pins each agent, and a different endpoint that lists its models
- **WHEN** a client sends `PUT /api/v1/setup/connection` for that endpoint with no `model`
- **THEN** the server saves the connection, `models.agents` holds no choice, and the boot attempt ends in `setup_required` with `models` in `missing`

#### Scenario: A write with no model on the same endpoint keeps the choices

- **GIVEN** a direct connection that pins each agent
- **WHEN** a client writes a new key for the same endpoint with no `model`
- **THEN** each agent keeps its model

#### Scenario: An endpoint with no listing asks for a model

- **GIVEN** an endpoint that answers the listing with 404, or with no models
- **WHEN** a client sends `PUT /api/v1/setup/connection` with no `model`
- **THEN** the server answers 400 `validation_error` whose `fieldErrors` names `model`, and writes nothing

#### Scenario: A write with no model keeps `harness.model`

- **GIVEN** a config with `harness.model`, and no choice of an agent
- **WHEN** a client writes a direct connection to a new endpoint with no `model`
- **THEN** `models` is not missing, and each agent runs `harness.model`

#### Scenario: A message that proves nothing asks for a model

- **GIVEN** an endpoint that lists its models, and answers the message with 403, 500, 529, or a 404 that does not know the model
- **WHEN** a client sends `PUT /api/v1/setup/connection` with no `model`
- **THEN** the server answers 400 `validation_error` whose `fieldErrors` names `model`, and writes nothing

#### Scenario: A public listing does not prove a key

- **GIVEN** an endpoint that lists its models for any key, and refuses a message with a bad key
- **WHEN** a client sends `PUT /api/v1/setup/connection` with a bad key and no `model`
- **THEN** the server answers 400 `validation_error` with the refusal of the credential, and writes nothing

### Requirement: A client signs in to a provider through the server

`POST /api/v1/setup/connection/sign-in` with `{ provider: "claude" | "openai" }` MUST start the CLIProxyAPI login of that provider. The SSE answer MUST give `authorize` with the authorization URL and the callback URL first, then `signed_in` or `failed`. A login that succeeds MUST record the cliproxy connection with the provider of the account, and start a boot attempt, or, in `ready`, a restart when the saved `models` block changed or an earlier change did not reach the runtime. A sign-in to a different provider than the saved one MUST drop each model id of `models.agents`, because the id names a model of the other account, and it MUST keep Auto. The `signed_in` frame MUST say if a restart runs. One connection change MUST run at a time.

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
- **THEN** `models.agents` holds no choice, and the setup step `models` is missing

#### Scenario: A sign-in to a different provider drops the model ids

- **GIVEN** a cliproxy connection with the provider `anthropic`, Auto for `conversation`, and a model id for `sandbox`
- **WHEN** a sign-in for `openai` succeeds
- **THEN** `conversation` keeps Auto, `sandbox` has no choice, and the setup step `models` is missing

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

#### Scenario: A login that writes no credential reports a failure

- **WHEN** the login container exits 0, and its output names no saved credential file in the credential folder
- **THEN** the stream gives `failed` with the tail of the output of the container, and the connection does not change

#### Scenario: No container engine refuses before the stream

- **WHEN** a client starts a sign-in and no container engine is ready
- **THEN** the server answers 503 `unavailable` as a JSON body with the reason of the engine
