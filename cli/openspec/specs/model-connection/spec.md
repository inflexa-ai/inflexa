# model-connection Specification

## Purpose
The user-owned chat-backend connection: the `models.connection` config block (managed local
proxy or any direct Anthropic/OpenAI-compatible endpoint), the environment-only secret channel
(`INFLEXA_MODEL_API_KEY`), boot resolution of the connection into the harness provider, the
setup-flow connection choice, and the rule that the provider identity is a configured fact —
never derived from a model id. Created by archiving change configure-model-connection.

## Requirements

### Requirement: The chat backend is a user-owned model connection

The user config SHALL carry a top-level `models` block whose `connection` field selects the chat
backend as a mode-discriminated union: `{ mode: "cliproxy", provider? }` (the managed local proxy)
or `{ mode: "direct", provider, baseURL, protocol?, supportsMultiPartToolContent? }` (any user-supplied endpoint). `provider` is
the vendor slug naming the model's provider — an OPEN string vocabulary (e.g. `anthropic`,
`openai`, `google`), a configured FACT in both modes, never derived from a model id. `protocol`
selects the harness provider kind (`"anthropic" | "openai" | "openai-compatible"`); `openai` is the
Responses wire of the OpenAI API. When absent it defaults to `anthropic` for `provider: "anthropic"`,
to `openai` for `provider: "openai"` at the host `api.openai.com`, and to `openai-compatible` otherwise.
`supportsMultiPartToolContent` states that an `openai-compatible` endpoint takes a tool message of parts.
Boot passes it to the harness, which then carries a tool picture to the model. In cliproxy mode the
model decides, not the account: a tool picture SHALL reach each model, except a model whose input, as the
model list of the proxy states it, has no image. An absent `models`
block SHALL resolve to `{ mode: "cliproxy", provider: "anthropic" }` — behavior identical to the
pre-change CLI. An invalid block SHALL fail closed to the default with a reported config error
(the existing config-schema pattern), never a silent partial parse.

`baseURL` SHALL be a single value every consumer derives from — one configured URL serves both
the chat wire path and any auxiliary request (model listing). Its convention is the protocol's:
for the `anthropic` protocol it is the `/v1`-terminated API root the wire layer appends
`/messages` to (e.g. `https://api.anthropic.com/v1` — the `@ai-sdk/anthropic` convention); for
`openai-compatible` it is the `/v1`-terminated root the wire layer appends `/chat/completions`
to, and for `openai` the same root the wire layer appends `/responses` to. No consumer SHALL assume a different form of the same `baseURL` (e.g. re-appending `/v1`),
and setup's endpoint prompt SHALL state the expected form.

#### Scenario: Absent block reproduces today's behavior

- **WHEN** `config.json` has no `models` block
- **THEN** the connection resolves to cliproxy mode with provider `anthropic`, and boot, chat, and
  provenance behave exactly as before the change

#### Scenario: A direct connection reaches a non-proxy endpoint

- **WHEN** `models.connection` is `{ mode: "direct", provider: "openai", baseURL: "https://api.openai.com/v1" }`
- **THEN** chat traffic targets that endpoint over the Responses protocol and CLIProxyAPI
  is neither required nor contacted by the chat path

#### Scenario: The provider openai at a gateway speaks OpenAI-compatible

- **WHEN** `models.connection` is `{ mode: "direct", provider: "openai", baseURL: "https://gw.corp/v1" }`
- **THEN** chat traffic targets that endpoint over the OpenAI-compatible protocol

#### Scenario: A tool picture reaches the model

- **WHEN** the connection uses the `anthropic` or the `openai` protocol at its endpoint, or the `openai-compatible`
  protocol with `supportsMultiPartToolContent: true`
- **THEN** boot states that the wire carries a tool picture, and the model gets the picture of a tool result

#### Scenario: The proxy carries a tool picture by the model

- **WHEN** the connection is cliproxy with provider `openai`, and the list of the proxy gives the model an image input
- **THEN** the model gets the picture of a tool result
- **AND** a model whose stated input has no image gets the sentence that it did not get the picture

#### Scenario: The proxy gives no list of inputs

- **WHEN** the read of the list fails in cliproxy mode, or the entry of a model states no input
- **THEN** boot continues, and such a model gets the picture of a tool result

#### Scenario: Protocol override for a gateway

- **WHEN** the connection is `{ mode: "direct", provider: "anthropic", baseURL: <gateway>, protocol: "openai-compatible" }`
- **THEN** the provider identity records `anthropic` while the wire protocol is OpenAI-compatible

#### Scenario: One anthropic baseURL serves chat and listing

- **WHEN** the connection is `{ mode: "direct", provider: "anthropic", baseURL: "https://api.anthropic.com/v1" }`
- **THEN** chat requests target `{baseURL}/messages` and the model listing targets
  `{baseURL}/models` — the same configured value satisfies both, with no second convention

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

### Requirement: Boot resolves the connection to a chat provider via the harness front door

Boot SHALL resolve `models.connection` into the harness's provider configuration and construct
the chat provider through the harness's exported factory (one construction path for both modes):
`cliproxy` resolves to the Anthropic kind at the proxy endpoint with the proxy client key;
`direct` resolves to the configured protocol kind at the configured `baseURL` with the env key.
Model resolution per mode: in `cliproxy` mode the existing behavior holds (config override, else
the elected default from the proxy's `/models` list — the deterministic, accessibility-validated
election defined by `default-model-election`, replacing the serving-order first match), guarded
by provider-family agreement — an auto-resolved id whose family does not match the configured
provider SHALL fail boot with a remediation message (this generalizes and replaces the
`model_not_claude` guard; with the default provider it is behavior-identical to it). In `direct`
mode an explicit model id is REQUIRED and no auto-resolve occurs; a missing model SHALL fail
boot actionably. The composition SHALL carry the connection's `provider` slug (the configured
fact) wherever the model's vendor identity is consumed.

#### Scenario: Cliproxy default boot is unchanged

- **WHEN** boot runs with the default connection and an authenticated Claude account
- **THEN** the provider targets the proxy endpoint over the Anthropic protocol with the elected
  Claude model — indistinguishable from the pre-change boot apart from the deterministic,
  validated pick

#### Scenario: Provider-family mismatch replaces model_not_claude

- **WHEN** the connection is cliproxy with provider `anthropic` and the proxy's `/models`
  election yields a non-Claude id
- **THEN** boot fails with a mismatch error naming the configured provider, the resolved id, and
  the remedies (authenticate the matching account via setup, or set the model/provider in config)

#### Scenario: Direct mode requires an explicit model

- **WHEN** the connection is `direct` and no model id is configured
- **THEN** boot fails with an actionable error pointing at the model config — no auto-resolve is
  attempted against the direct endpoint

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

### Requirement: No provider identity is ever derived from a model id

The CLI SHALL contain no mapping from model-id substrings or families to provider slugs. Every consumer of the model's vendor identity (provenance, telemetry) SHALL read the recorded or configured provider slug, never a family sniffing heuristic. When a recorded reply has a model id but no valid provider slug, provenance uses `unknown/<model>` without guessing a vendor.
The family-preference ranking used to pick a cliproxy default model MAY remain as a ranking
heuristic only — its output is a model id, never a provider identity.

#### Scenario: Provenance records the configured provider

- **WHEN** a run executes over a direct connection `{ provider: "deepseek", baseURL: … }` with
  model `some-alias-v2`
- **THEN** the provenance model identity is `deepseek/some-alias-v2` — taken from the recorded provider, with no family sniffing

### Requirement: Setup detects and adopts ecosystem provider environment

`inflexa setup`'s direct path SHALL detect the conventional provider environment variables and
offer a pre-filled connection the user confirms, copying only the non-secret fields into
`config.models.connection`. The detection set SHALL be: `ANTHROPIC_API_KEY` / `ANTHROPIC_BASE_URL`
(⇒ provider `anthropic`, protocol `anthropic`) and `OPENAI_API_KEY` / `OPENAI_BASE_URL` (⇒ provider
`openai`, protocol `openai` at the host `api.openai.com` and `openai-compatible` at each other host). The adopted `baseURL` SHALL be normalized to the
`/v1`-terminated form the wire layer requires — appending `/v1` when the path carries no version
segment, and defaulting to the provider's public API root when no `*_BASE_URL` is set — and the
normalized value SHALL be shown as an editable pre-fill the user confirms before it is written.
Only `provider`, `baseURL`, and `protocol` SHALL be written to config; the API key SHALL NOT be
copied (it remains an environment read per "The direct-mode secret comes from the environment
only"). When both ecosystem sets are present, interactive setup SHALL prompt which to adopt.
Adoption is an INTERACTIVE affordance only: under batch resolution (`--yes` or any non-TTY run)
setup SHALL NOT adopt from the environment — the connection facts must be explicit answers, and a
batch direct run without them SHALL fail during upfront validation naming the missing flags and
file keys. Declining the offer SHALL fall through to the existing manual
endpoint/provider/protocol prompts. The CLI SHALL NOT adopt `ANTHROPIC_AUTH_TOKEN` (Anthropic-wire
Bearer auth is out of scope pending a harness capability) nor Bedrock/Vertex environment (no
direct-mode signer).

#### Scenario: Anthropic environment adopted with a normalized baseURL

- **WHEN** the user takes the direct path with `ANTHROPIC_API_KEY` set and
  `ANTHROPIC_BASE_URL=https://api.anthropic.com`
- **THEN** setup offers provider `anthropic`, protocol `anthropic`, and baseURL
  `https://api.anthropic.com/v1` (normalized) as an editable pre-fill; on confirmation
  `config.models.connection` carries exactly those three fields and no key

#### Scenario: Key present but base URL absent defaults to the provider root

- **WHEN** `ANTHROPIC_API_KEY` is set and `ANTHROPIC_BASE_URL` is unset
- **THEN** the offered baseURL defaults to `https://api.anthropic.com/v1` (and symmetrically
  `https://api.openai.com/v1` with protocol `openai` for the OpenAI set)

#### Scenario: OpenAI-compatible environment adopted verbatim

- **WHEN** `OPENAI_API_KEY` is set and `OPENAI_BASE_URL=https://gw.corp/v1`
- **THEN** setup offers provider `openai`, protocol `openai-compatible`, baseURL
  `https://gw.corp/v1` (already `/v1`-terminated, unchanged), copied to config on confirmation

#### Scenario: Both ecosystems present prompts the user

- **WHEN** both `ANTHROPIC_API_KEY` and `OPENAI_API_KEY` are set in an interactive setup
- **THEN** setup prompts which provider to adopt before pre-filling the connection

#### Scenario: Batch direct setup requires explicit answers

- **WHEN** `setup --yes --connection direct` runs with `ANTHROPIC_API_KEY` set but no
  `--base-url`/`--provider` answers
- **THEN** nothing is adopted and setup fails upfront naming the missing answers — the env key
  remains only the runtime secret, never a source of connection facts

#### Scenario: The adopted key is never copied to config

- **WHEN** any ecosystem environment is adopted at setup
- **THEN** `config.models.connection` contains `provider`/`baseURL`/`protocol` only, and
  `config.json` contains no API key material

#### Scenario: Declining the offer falls through to manual entry

- **WHEN** a provider environment is detected but the user declines the pre-filled offer
- **THEN** setup runs the existing manual endpoint, provider, and protocol prompts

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

### Requirement: Setup detects a credential-helper setup and offers the credential-source path

`inflexa setup` SHALL detect a credential-helper Anthropic setup and offer the credential-source
path, writing only the source's variable name / command and scheme — never a token — and validating
the source before it is saved. Detection SHALL use read-only signals: `claude auth status` reporting
an api-key-helper auth method, an `apiKeyHelper` entry in the user's `~/.claude/settings.json` (or the
managed settings file), or `ANTHROPIC_AUTH_TOKEN` present in the environment. The offer SHALL be
opt-in: the user SHALL supply or confirm the command (which MAY be pre-filled from the user's OWN
user-level settings), and setup SHALL NOT silently lift and execute the organization's
managed-settings helper without the user's confirmation. Before writing config, setup SHALL run the
resolved source once and validate it against the configured endpoint with a PROBE LADDER in which
`GET {baseURL}/models` is opportunistic and a protocol-shaped message request is authoritative:

- A 2xx from `{baseURL}/models` passes the probe (and its ids MAY seed the model prompt's pre-fill
  list).
- An HTTP 401 or 403 from ANY rung fails the probe with an actionable message naming the likely
  cause (command, scheme, or endpoint).
- Any other `/models` outcome (404, 405, 5xx, network failure) SHALL NOT fail the probe; setup
  escalates to the authoritative rung: a `max_tokens: 1` message POST shaped by the connection's
  protocol (`{baseURL}/messages` with the `anthropic-version` header for `anthropic`;
  `{baseURL}/chat/completions` for `openai-compatible`) — the one request that tests a NECESSARY
  condition of the connection. The interactive progress line SHALL name this one-time 1-token spend.
- On the message rung, a 2xx OR a definite model-not-found error body passes (the request cleared
  authentication and routing — everything a credential probe asserts).
- Any other message-rung outcome is AMBIGUOUS (enterprise gateways signal auth failures with
  non-standard statuses, e.g. 500): setup SHALL show the status and a body excerpt and offer to
  save the auth block anyway, rather than silently discarding a possibly-working credential source.

Only the source name/command and scheme SHALL be written to `models.connection.auth`.

#### Scenario: A detected helper setup offers the credential-source path

- **WHEN** setup's direct path runs and `claude auth status` reports an api-key-helper method (or an
  `apiKeyHelper` is present in the user's Claude settings)
- **THEN** setup offers the credential-source path (credential command or env bearer token) instead
  of only prompting for a static key

#### Scenario: The user confirms the command and no token is written

- **WHEN** the user chooses the credential-command path and supplies/confirms a command
- **THEN** `models.connection.auth` records `{ kind: "command", command, scheme, ... }` and
  `config.json` contains no token material

#### Scenario: The validation probe catches a bad configuration

- **WHEN** the supplied command, scheme, or endpoint is wrong and a probe rung answers 401 or 403
- **THEN** setup reports an actionable error naming the likely cause and does not write the broken
  `auth` block

#### Scenario: A missing /models route does not fail the probe

- **WHEN** the gateway 404s `GET {baseURL}/models` under a valid bearer but answers the
  `max_tokens: 1` message POST with 2xx
- **THEN** the probe passes and the auth block is written — the optional listing route's absence is
  not treated as a credential failure

#### Scenario: An ambiguous probe outcome offers save-anyway

- **WHEN** the message rung answers a non-2xx, non-401/403 status (e.g. a gateway that responds 500
  `invalid token` for every rejection)
- **THEN** setup shows the status and a body excerpt and asks whether to save the auth block anyway;
  declining discards it, accepting writes it unchanged

#### Scenario: The org managed-settings helper is not auto-executed

- **WHEN** only an org-managed `managed-settings.json` `apiKeyHelper` is present (no user-level entry)
- **THEN** setup surfaces that a helper was detected but requires the user to confirm the command
  before Inflexa will run it — it does not auto-execute the managed helper

### Requirement: A direct credential source is declarable as answers

The direct connection's refreshing credential source SHALL be answerable without the interactive
detection/offer flow: `--auth-env <VAR> --auth-scheme x-api-key|bearer` declares the env-variable
source, and `--auth-command <cmd> --auth-scheme x-api-key|bearer [--auth-format raw|exec-credential]`
declares the command source (file: `connection.auth.{kind,var,command,scheme,format,ttlMs}`). The
answers are token-free by construction — only the variable name, command string, scheme, format,
and ttl are ever accepted or persisted, mirroring the existing `models.connection.auth` block.
When validation is enabled, an answered source SHALL be validated with the existing probe ladder
before it is persisted, and must PASS: any outcome short of a pass — a definite rejection, an
unreachable endpoint, or an ambiguous non-standard answer — FAILS the run with the probe's
response shown (batch has no save-anyway confirm; `--no-validate` skips the probe and persists
the token-free source unvalidated — the deliberate escape for gateways that cannot pass a
standards-shaped probe).
Credential-helper DETECTION remains an interactive affordance: batch runs never read the Claude
settings files or offer detected helpers.

#### Scenario: An answered command source is probed then persisted

- **WHEN** `setup --yes --connection direct --base-url <url> --provider anthropic --model <id> --auth-command "my-helper" --auth-scheme bearer` runs with validation on and the probe ladder passes
- **THEN** `models.connection.auth` persists `{kind: "command", command: "my-helper", scheme: "bearer"}` with no token material anywhere in config

#### Scenario: A failing answered source fails the provision

- **WHEN** the same run's probe draws a definite auth rejection
- **THEN** setup exits non-zero with the probe's actionable message and the auth block is not persisted

#### Scenario: An ambiguous probe answer fails hard in batch

- **WHEN** the same run's probe draws a non-standard status (e.g. a gateway's 500-for-bad-token)
- **THEN** setup exits non-zero showing the status and body excerpt, names `--no-validate` as the escape, and persists nothing

### Requirement: The connection accepts a request timeout and a retry count

Both arms of `models.connection` MUST accept optional `requestTimeoutMs` and `maxRetries` fields. `requestTimeoutMs` accepts only a positive integer and applies per attempt. `maxRetries` accepts only a non-negative integer, and zero means no retries. Boot MUST carry the values into the harness provider configuration for every per-model provider over the connection. An absent `requestTimeoutMs` MUST default to 1200000 ms (20 minutes) per attempt. An absent `maxRetries` MUST keep the harness default.

#### Scenario: A configured timeout reaches the provider

- **WHEN** the connection is `{ mode: "direct", ..., requestTimeoutMs: 1800000 }`
- **THEN** each harness provider config that boot builds carries `requestTimeoutMs: 1800000`

#### Scenario: A cliproxy timeout reaches the provider

- **WHEN** the connection is `{ mode: "cliproxy", requestTimeoutMs: 1800000 }`
- **THEN** each harness provider config that boot builds carries `requestTimeoutMs: 1800000`

#### Scenario: A configured retry count reaches the provider

- **WHEN** the connection carries `maxRetries: 3`
- **THEN** each harness provider config that boot builds carries `maxRetries: 3`

#### Scenario: A zero retry count reaches the provider

- **WHEN** the connection carries `maxRetries: 0`
- **THEN** the config resolution reports no config error, and each harness provider config that boot
  builds carries `maxRetries: 0`

#### Scenario: An absent timeout uses the 20-minute default

- **WHEN** the connection carries neither `requestTimeoutMs` nor `maxRetries`
- **THEN** the resolved connection and each harness provider config carry `requestTimeoutMs: 1200000`
- **AND** neither carries `maxRetries`, so the harness keeps its default retry count

#### Scenario: An invalid value fails closed

- **WHEN** the config carries a zero, negative, or non-integer `requestTimeoutMs`, or a negative or
  non-integer `maxRetries`
- **THEN** the config resolution reports a config error through the existing config-schema pattern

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

### Requirement: A failed listing names its request

When the listing of `GET /api/v1/models` or of `POST /api/v1/setup/connection/models` fails after its request to the endpoint, the answer MUST give `request` beside `reason`: the `method`, the `path` of the URL with no query, and the HTTP `status`, or `null` when no status came. A failure before the request MUST give `request` `null`.

#### Scenario: The endpoint refuses the key

- **WHEN** the endpoint answers `GET /v1/models` with 401
- **THEN** the answer is `{ models: null, reason, request: { method: "GET", path: "/v1/models", status: 401 } }`

#### Scenario: The endpoint does not answer

- **WHEN** the connection to the endpoint fails
- **THEN** `request` gives the method and the path, and `status` `null`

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
