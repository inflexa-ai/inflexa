# agent-model-selection Specification

## Purpose
Per-agent model selection over the one shared model connection: the `models.agents` config map
for the two user-facing agents (conversation, sandbox), per-agent resolution and provider
construction, the Provider-category palette commands with dynamic model listing, and the
live/scheduled application semantics gated on agent-work idleness. Created by archiving change
select-seat-models.

## Requirements

### Requirement: Palette commands switch an agent's model through a listing picker

The command palette MUST offer `Switch chat model`, `Switch sandbox model`, and `Switch observer model` under the `Provider` category. Each command MUST be enabled only when the runtime of the local server is booted. Each command MUST open a picker that lists the models of the shared connection, which the local server reads (`GET /api/v1/models`). In cliproxy mode the source is the `/models` route of the proxy. In direct mode the source is `{baseURL}/models` for both protocols. That `baseURL` MUST be the configured one that the chat path uses, never a variant. The picker MUST mark the choice of the role (`GET /api/v1/agents`). When the agent list says that Auto is available, the picker MUST offer the row `Auto` first, also when the listing fails. For an Auto role, the marked row is `Auto`. The left and right keys MUST change the effort of the cursor row, also of `Auto`. While the listing runs, the TUI MUST show a notice, and when the listing fails, it MUST show the reason, also above a picker that still has the row `Auto`.

The server MUST stop one listing after 10 s, the headers and the body together, because the route lifts the idle timeout of the connection. A listing that failed MUST give `models: null` with `reason`, one clause for a person. When the listing fails, the picker MUST degrade to free-text model entry, pre-filled with the current model of the role. It MUST show the reason under the field. The picker MUST also offer a manual-entry row when the listing succeeds. That row MUST stay offered for each filter text. Back from the manual field MUST return to the listing.

Each listed model MUST carry `releasedAt`: the release date of its source, as an ISO 8601 string, or `null`. A source gives the date as `created_at` (RFC 3339) or as `created` (Unix seconds). An absent or invalid value, the epoch, or an earlier time MUST give `null`, because a source can give the epoch for an unknown date. The server MUST give the date of the source with no correction.

The listing MUST come newest first. A model with no date MUST come after each dated model. The id, in ascending order, MUST break a tie, thus the order does not depend on the serving order. The picker MUST show the models in this order.

On the Anthropic protocol in direct mode, the listing MUST ask for 1000 models for each page, the maximum of the Anthropic List Models route. It MUST read the next page after the `last_id` of each page that reports `has_more: true`. The read MUST stop after 10 pages, or when a page gives no new `last_id`, and the listing then gives the models that it read. The listing MUST give each id one time. A failed page MUST fail the listing with the same reasons as a failed first page. The 10 s bound MUST cover all pages together.

In direct mode, the listing and the validation MUST authenticate as the chat does. A configured `auth` resolves its credential source and applies only its named scheme. Only an absent `auth` uses the static env-key resolution. A credential-source failure MUST degrade through the listing and validation paths, and it MUST NOT crash.

For the Anthropic protocol, a committed listed or free-text selection MUST pass the bounded `count_tokens` check of accessibility, which has no cost. A definite `not_found_error` MUST keep the dialog open and persist nothing. A 200, or an inconclusive timeout, network, or other-status outcome, MUST commit. An OpenAI-compatible connection MUST commit with no validation request.

The picker MUST commit through `PUT /api/v1/agents/:role`. The body is `{ model, effort }`, and `model: null` is Auto. The server runs the validation of a model id, and it refuses a definite `not_found_error` with 400 `validation_error`. Otherwise it writes the model and the effort of `models.agents.<role>` in ONE config write, at once, apart from when the runtime can apply it. With one write, a failure cannot change the model and leave the effort. While the server boots (the phase `starting`), the route answers 409 `conflict` after the validation and writes nothing, because the boot reads `models.agents` and `models.efforts` one time.

#### Scenario: Picker lists live models and marks the current one

- **WHEN** the user runs `Switch sandbox model` on a booted cliproxy runtime
- **THEN** the picker shows the proxy's current model ids with the active model of `sandbox` marked, and choosing one writes `models.agents.sandbox`

#### Scenario: An unlisted id is reachable from a successful listing

- **WHEN** the picker lists models and the user filters by an id the connection does not enumerate
- **THEN** the manual-entry row remains offered, selecting it opens an empty free-text field, and escape returns to the listing

#### Scenario: Listing failure degrades to free text

- **WHEN** the direct endpoint's model listing request fails
- **THEN** the picker offers free-text entry, the entered id persists exactly as typed after the same commit-time validation, and no switch capability is lost

#### Scenario: The anthropic listing derives from the chat baseURL

- **WHEN** the connection is direct-anthropic with the `/v1`-terminated `baseURL` chat requires
- **THEN** the listing request targets `{baseURL}/models` and succeeds under the exact configuration where chat works

#### Scenario: The picker authenticates with the configured credential source

- **WHEN** the connection is direct-anthropic with a `bearer` command `auth` block and the user opens a role's picker
- **THEN** listing carries `Authorization: Bearer <minted token>` and no `x-api-key`, and commit-time validation authenticates identically

#### Scenario: An inaccessible pick is rejected in-dialog, not persisted

- **WHEN** the user commits a model whose `count_tokens` check answers `not_found_error`
- **THEN** the dialog stays open with an account-accessibility error and `models.agents` is not written

#### Scenario: A flaky validation does not block a switch

- **WHEN** the user commits a model and `count_tokens` times out
- **THEN** the selection persists through the existing inconclusive-accept rule

#### Scenario: A hung endpoint gives a reason

- **GIVEN** a model endpoint that accepts the connection and sends no answer
- **WHEN** the user opens the picker
- **THEN** the server ends the listing after 10 s, and the picker shows the free-text field with the timeout as the cause

#### Scenario: The listing gives the release date of each model

- **WHEN** the endpoint lists one model with `created_at` `2026-09-21T00:00:00Z` and one model with `created` `1760000000`
- **THEN** `GET /api/v1/models` gives each model with `releasedAt` as the ISO 8601 form of its date

#### Scenario: An epoch date counts as no date

- **WHEN** the endpoint lists a model with `created_at` `1970-01-01T00:00:00Z`, or a model with no date field
- **THEN** that model has `releasedAt: null`, and it comes after each dated model

#### Scenario: The listing comes newest first

- **WHEN** the endpoint serves an older dated model, then an undated model, then a newer dated model
- **THEN** the listing gives the newer dated model, then the older dated model, then the undated model

#### Scenario: The direct Anthropic listing reads each page

- **GIVEN** a direct connection on the Anthropic protocol whose first page reports `has_more: true` with a `last_id`
- **WHEN** the user opens a role's picker
- **THEN** the server asks for the next page after that `last_id`, and the picker lists the models of each page

#### Scenario: A gateway that ignores the cursor keeps its listing

- **GIVEN** a direct connection on the Anthropic protocol whose next page reports `has_more: true` with the same `last_id` as the page before
- **WHEN** the user opens a role's picker
- **THEN** the server stops the read, and the picker lists each model of the pages that it read one time

### Requirement: The TUI surfaces the connection and the active and pending agent models

The TUI SHALL render the shared connection identity, and the active model for
conversation, sandbox, and observer, from the local server: the connection from
the boot state (`GET /api/v1/server`, at the ready edge), and the role models
with each pending selection from the agent list (`GET /api/v1/agents`). The
server has no notification stream, thus the TUI SHALL read the agent list again
on its read edges: the ready edge of the boot, the edge where its chat stops
being busy, and after its own save. It SHALL surface any pending role selection
until a read shows that it applied.

#### Scenario: Status shows the connection and all role models

- **WHEN** the runtime is ready with two distinct resolved model ids
- **THEN** the TUI shows provider, mode, and the active conversation, sandbox, and observer models without requiring the user to inspect config

#### Scenario: Pending switch is visible, not silent

- **WHEN** a sandbox switch is scheduled behind in-flight work
- **THEN** the TUI shows the pending selection of sandbox, and clears it at the first read edge after the switch applied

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

### Requirement: The agent routes give and take the saved choice

`GET /api/v1/agents` MUST answer in each phase with `agents` and `auto`. `auto` is true when the configured connection has Auto, which only a cliproxy connection has. Each agent has these fields:

- `saved`: the saved model choice as `{ model }`, or `null` when the role has no choice. `model: null` is Auto. The value comes from the config, thus a save shows in it before the boot.
- `effort`: the effort of the role in the config: `models.efforts.<role>`, else the default of the role.
- `current`: the selection that the live runtime runs, or `null` before the runtime boots. For an Auto role, its `model` is the elected model.
- `pending`: a selection that waits for the agent work in flight, or `null`.

`PUT /api/v1/agents/:role` MUST take `{ model, effort }`, where `model` is an id or `null` for Auto. A body with no `model` MUST get 400 `validation_error`. Auto under a direct connection MUST get 400 `validation_error` with a field error on `model`, and write nothing. With no runtime, the route MUST save Auto with no request to the proxy. On a ready runtime, the route MUST elect the model first, then save Auto and apply the elected model as a switch. A failed election MUST answer 503 `unavailable` and write nothing. A ready runtime keeps the connection of its boot. When the config names a different provider, mode, or endpoint, the route MUST save the choice for the next boot and MUST NOT touch the live agent.

#### Scenario: The saved choice before the boot

- **GIVEN** a server in `setup_required` with a cliproxy connection
- **WHEN** a client sends `PUT /api/v1/agents/conversation` with `{ "model": "claude-opus-5-5", "effort": "high" }` and `PUT /api/v1/agents/sandbox` with `{ "model": null, "effort": "medium" }`
- **THEN** `GET /api/v1/agents` gives `saved` `{ "model": "claude-opus-5-5" }` with `effort` `high` for `conversation`, and `{ "model": null }` with `effort` `medium` for `sandbox`, and `current` `null` for each one
- **AND** `models.agents` of the config is `{ "conversation": "claude-opus-5-5", "sandbox": null }`

#### Scenario: An agent with no choice

- **GIVEN** a config with no `models.agents` and no `harness.model`
- **WHEN** a client sends `GET /api/v1/agents`
- **THEN** each agent has `saved` `null` and its default `effort`, and `auto` is true for the default connection

#### Scenario: Auto on a ready runtime

- **GIVEN** a ready runtime whose `conversation` agent runs `claude-sonnet-5-5`, and a proxy that elects `claude-opus-5-5`
- **WHEN** a client sends `PUT /api/v1/agents/conversation` with `model` `null`
- **THEN** the config holds `null`, and the agent runs `claude-opus-5-5`

#### Scenario: Auto under a direct connection

- **GIVEN** a direct connection
- **WHEN** a client sends `GET /api/v1/agents`, and then `PUT /api/v1/agents/sandbox` with `model` `null`
- **THEN** `auto` is false, the server answers 400 `validation_error` that names the field `model`, and the config does not change

#### Scenario: An election that fails

- **GIVEN** a ready runtime, and a proxy that does not answer
- **WHEN** a client sends `PUT /api/v1/agents/conversation` with `model` `null`
- **THEN** the server answers 503 `unavailable`, and the config and the live agent do not change

#### Scenario: A runtime that keeps an old connection

- **GIVEN** a ready runtime, and a config whose connection changed after the boot
- **WHEN** a client sends `PUT /api/v1/agents/sandbox` with a model or with Auto
- **THEN** the server saves the choice with the status `scheduled` and `pending` `null`, and the live agent does not change

#### Scenario: A boot that ends during the check of the model

- **GIVEN** a server whose boot runs
- **WHEN** a client sends `PUT /api/v1/agents/sandbox` with a model, and the runtime becomes ready during the check of the model
- **THEN** the server saves the choice, and the live agent runs it
- **AND** for Auto, whose elected model the server did not read, the server answers 409 `conflict`, and the config does not change

### Requirement: Each agent has a saved model choice on the shared connection

The `models` config block MUST carry an `agents` map with the roles `conversation` (the chat agent and its sub-agents), `sandbox` (the step agents, the data profile, the run synthesis, and the step metadata), and `observer` (the observation log of a chat thread). Each entry is the saved choice of the role. An entry MUST NOT name its own provider or endpoint. A key of a role that does not exist MUST NOT stop the load of the file.

A saved choice has one of these values:

- a model id of the one configured connection (`model-connection`)
- `null`, which is Auto: the role runs the model that the proxy elects (`default-model-election`), under the check of the provider family. For `observer`, Auto is its default (see "A proxy observer defaults to the small model that the proxy serves"). Auto is valid only for a cliproxy connection. Under a direct connection, `null` counts as no choice.

A role with no entry takes `harness.model`, the older setting for all roles, as its choice. The `observer` role takes its default in place of `harness.model`. With no `harness.model`, the role has no choice. A choice of the role, also Auto, MUST win over `harness.model`. The setup gate, the boot, and the agent view MUST read the choice with the same rule.

A boot that runs without the gate MUST elect the model of a role with no choice under a cliproxy connection. Under a direct connection, it MUST fail with `model_required`, which names each such role. The composition MUST make one chat-provider instance for each distinct model and effort, and one stable swappable handle for each role. Each consumer of the model identity of a role MUST get the resolved value.

#### Scenario: Two roles, two models, one connection

- **WHEN** the connection is cliproxy/anthropic and `models.agents` is `{ conversation: "claude-opus-4-8", sandbox: "claude-sonnet-4-5" }`
- **THEN** chat turns run on `claude-opus-4-8`, and the step, profile, and internal analysis agents run on `claude-sonnet-4-5`
- **AND** the two roles use the same proxy endpoint and key

#### Scenario: An Auto role runs the elected model

- **GIVEN** a cliproxy connection, `harness.model` set to `claude-sonnet-4-5`, and `models.agents` set to `{ conversation: null }`
- **WHEN** the runtime boots, and the proxy elects `claude-opus-5-5`
- **THEN** `conversation` runs `claude-opus-5-5`, and `sandbox` runs `claude-sonnet-4-5`

#### Scenario: One `harness.model` serves each role

- **WHEN** `models.agents` is absent and `harness.model` names one id
- **THEN** `conversation` and `sandbox` resolve to that id
- **AND** under a cliproxy connection, `observer` runs the small model of the provider, and under a direct connection, `observer` runs that id

#### Scenario: Direct mode takes the small model of the provider

- **WHEN** a direct anthropic connection has `harness.model`, and `models.agents.observer` is `claude-haiku-5-5`
- **THEN** `observer` runs `claude-haiku-5-5`

#### Scenario: Direct mode gives the observer the chat model

- **WHEN** a direct anthropic connection has `harness.model`, and `models.agents` names no `observer`
- **THEN** `observer` runs the choice of `conversation`, here `harness.model`, and no small model

#### Scenario: Direct mode requires each role

- **WHEN** a direct connection has no `harness.model`, and only `models.agents.conversation` names a model
- **THEN** a boot without the gate fails one time with `model_required` that names `sandbox`
- **AND** `sandbox: null` gives the same result

#### Scenario: A config file with a `utility` key

- **GIVEN** a config file whose `models.agents` and `models.efforts` hold a `utility` key
- **WHEN** the cli reads the file
- **THEN** the file loads, each role keeps its choice, and no agent `utility` exists

### Requirement: A model switch applies live only when no agent work is in flight

The runtime SHALL track in-flight agent work — analysis runs, data profiling,
and chat turns. A persisted role-model selection SHALL apply to the live runtime
immediately when no agent work is in flight; otherwise it SHALL be pending and
apply when the last in-flight work settles. Application SHALL reconstruct that
role's provider inner and, only for `sandbox`, its provenance emitters with the
new `{provider}/{model}` name.

Every swappable provider and emitter SHALL reach consumers as a stable delegating
handle injected once at composition. Applying a switch SHALL replace only the
CLI-owned target behind the selected handle, never mutate an object a consumer
holds. In-flight work SHALL complete and record provenance under the model that
started it; no request SHALL observe a mid-flight role change, and a streamed
chat response SHALL never be interrupted by a switch. An indeterminate busy
state SHALL defer.

#### Scenario: Idle switch applies immediately

- **WHEN** the user switches chat with no run, profile, or chat turn in flight
- **THEN** the next chat turn uses the new model, and the sandbox handle is unchanged

#### Scenario: Busy switch is scheduled, then lands at settlement

- **WHEN** the user switches sandbox while an analysis run is executing
- **THEN** running work completes on the old model, the selection is persisted/pending, and the new provider applies after all work settles

#### Scenario: A chat turn defers the swap to the turn boundary

- **WHEN** the user switches chat while a chat response is streaming
- **THEN** the stream completes uninterrupted on the old model and the swap lands before the next turn

#### Scenario: A consumer that snapshots its deps still observes the swap

- **WHEN** a harness consumer captured the sandbox provider handle at registration and sandbox is switched while idle
- **THEN** its next call reaches the new inner provider through that same captured handle

### Requirement: A proxy observer defaults to the small model that the proxy serves

The table of the known providers MUST give a conventional small model next to the conventional default model, where the convention is clear: `claude-haiku-5-5` for `anthropic`, `gpt-5-mini` for `openai`, and `gemini-2.5-flash` for `google`. Under a cliproxy connection, an `observer` role with no choice, or with Auto, MUST run the small model of the configured provider. The boot, and a save of Auto on a live runtime, MUST ask the proxy if it serves that model, with the check of `default-model-election`. When the answer is a definite "not found", the observer MUST run the model of `conversation`, and the boot MUST log the change one time, at `warn`. An inconclusive answer keeps the small model. A direct connection never takes the small model.

#### Scenario: An observer with no choice runs Haiku

- **GIVEN** a cliproxy/anthropic connection, and `models.agents` with no `observer`
- **WHEN** the runtime boots, and the proxy serves `claude-haiku-5-5`
- **THEN** `observer` runs `claude-haiku-5-5`

#### Scenario: A small model that the proxy does not serve gives the observer the chat model

- **GIVEN** a cliproxy/anthropic connection, `models.agents` with no `observer`, and a proxy that answers "not found" for `claude-haiku-5-5`
- **WHEN** the runtime boots
- **THEN** `observer` runs the model of `conversation`, and one `warn` record names the two models

#### Scenario: An inconclusive check keeps the small model

- **GIVEN** a cliproxy/anthropic connection, `models.agents` with no `observer`, and a proxy whose check of `claude-haiku-5-5` is inconclusive
- **WHEN** the runtime boots
- **THEN** `observer` runs `claude-haiku-5-5`

#### Scenario: Auto replaces a model that the user chose

- **GIVEN** a ready runtime whose observer runs a model that the user chose
- **WHEN** a client saves Auto for `observer`
- **THEN** the observer runs the small model of the provider

#### Scenario: Auto on a live runtime checks the small model

- **GIVEN** a ready cliproxy runtime, and a proxy that answers "not found" for the small model of the provider
- **WHEN** a client saves Auto for `observer`
- **THEN** the observer runs the model that the chat runs now

### Requirement: A provider with no small model gives the observer the chat model

When the connection is direct, or the provider has no small model, the `observer` with no choice, or with Auto, MUST take the choice of `conversation`. Thus the observer runs the chat model, and the boot does not fail for the observer. A live switch of the chat model MUST move such an observer to the same model.

#### Scenario: A provider with no small model falls back to the chat model

- **GIVEN** a connection of the provider `qwen`, and no observer choice
- **WHEN** the runtime boots
- **THEN** `observer` runs the model of `conversation`, and the boot does not fail

#### Scenario: A live switch of the chat model moves the observer

- **GIVEN** a ready runtime of the provider `qwen`, and no observer choice
- **WHEN** a client switches `conversation` to `qwen3-max`
- **THEN** `observer` runs `qwen3-max`

#### Scenario: A direct observer with no choice runs the chat model

- **GIVEN** a direct anthropic connection, `models.agents` set to `{ conversation: "claude-sonnet-5" }`, and no observer choice
- **WHEN** the runtime boots
- **THEN** `observer` runs `claude-sonnet-5`, and the boot sends no check of a small model

### Requirement: The runtime gives the observer model to the harness

The boot MUST resolve the `observer` role with its own effort, make one stable swappable provider handle for it, and give that provider and its model id to the harness as the observer of the chat runtime. No catalog role runs on `observer`. The default effort of `observer` MUST be `low`.

#### Scenario: The chat and the observer run on two models

- **GIVEN** `models.agents` set to `{ conversation: "claude-opus-5-5", observer: "claude-haiku-5-5" }`
- **WHEN** a chat turn runs a pass of the observation log
- **THEN** the observer request goes to `claude-haiku-5-5`, and the requests of the chat go to `claude-opus-5-5`

### Requirement: A pin of setup does not reach the observer

A model that setup pins for each role MUST reach only `conversation` and `sandbox`. The `observer` keeps its own choice or its default: under a cliproxy connection, the small model of the provider, else the choice of `conversation`. Under a direct connection, the default is the choice of `conversation`.

#### Scenario: A pin keeps the observer on the small model

- **GIVEN** a cliproxy anthropic setup with the answered model `claude-sonnet-5`
- **WHEN** setup pins the model
- **THEN** `models.agents` holds `claude-sonnet-5` for `conversation` and `sandbox`, and no `observer` key, thus `observer` runs `claude-haiku-5-5`

#### Scenario: A direct pin gives the observer the chat model

- **GIVEN** a direct anthropic setup with the answered model `claude-sonnet-5`
- **WHEN** setup writes the connection
- **THEN** `models.agents` holds `claude-sonnet-5` for `conversation` and `sandbox`, and no `observer` key, thus `observer` runs `claude-sonnet-5`

### Requirement: Setup answers the observer model

`inflexa setup` MUST take the observer model as the answer `--observer-model`, or `connection.observerModel` in a `--config` file. Setup MUST check the answered observer model as it checks the answered `--model`, and a model that the endpoint does not serve MUST fail the run. A direct connection MUST write the observer model in the same write as the connection. Setup MUST show which model the observer uses.

#### Scenario: Setup shows the observer model

- **GIVEN** a batch direct run to `deepseek` with `--model deepseek-chat`, and no observer model
- **WHEN** setup ends
- **THEN** the output says that the observer uses `deepseek-chat`

#### Scenario: A direct observer model that the endpoint does not serve writes nothing

- **GIVEN** a batch direct run whose observer model the endpoint does not serve
- **WHEN** setup checks the answers
- **THEN** the run fails, and the config does not change

#### Scenario: The observer model lands with the connection

- **GIVEN** a batch direct run with `--observer-model small-1`
- **WHEN** setup writes the connection
- **THEN** `models.agents.observer` is `small-1`

### Requirement: The agent view says which agent takes Auto

Each agent view MUST give `auto`: true when the agent can take Auto, which is a cliproxy connection. The model picker MUST offer Auto only to an agent whose `auto` is true. The Auto row of `observer` MUST say that it runs the small model of the provider, else the chat model.

#### Scenario: The observer of a provider with no small model shows Auto

- **GIVEN** a cliproxy connection of the provider `qwen`
- **WHEN** a client reads the agents
- **THEN** each agent gives `auto: true`, and `observer` shows the saved choice Auto
