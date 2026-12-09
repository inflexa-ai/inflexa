## MODIFIED Requirements

### Requirement: The setup status gives each dependency

`GET /api/v1/setup` MUST answer 200 with `engine`, `postgres`, `connection`, `embedding`, `signInProviders`, `images`, and `license`, in each phase. The read MUST write nothing, and it MUST NOT ask Nexus.

- `engine`: the selected runtime or `null`, `ready`, and each supported engine with its `id`, `label`, `ready`, and for an engine that does not answer its `reason` (`not_installed`, `not_running`, or `denied`) and its `message`.
- `postgres`: `provisioned` (the compose file exists), the resolved `settings` with no password, and the `job` or `null`.
- `connection`: the `mode`, the `provider`, and `ready`.
- `signInProviders`: each account kind of the CLIProxyAPI sign-in, in the order of the setup choice, with its `id` and its display name `label`. The `id` is the `provider` of `POST /api/v1/setup/connection/sign-in`.
- `embedding`: the `mode`, `ready`, and for an embedder that does not resolve the `reason` `not_configured` and its `message`.
- `images`: the body of `GET /api/v1/sandbox`.
- `license`: the state of the license gate, or `null` before the first activation.

A `reason` is for a GUI, which puts it in its own words. A `message` is for the TUI and the CLI, and its remedy can name a terminal command.

#### Scenario: The status of a fresh machine

- **GIVEN** a fresh data home, and Docker that answers and Podman that is not installed
- **WHEN** a client sends `GET /api/v1/setup`
- **THEN** `engine.selected` is `null`, `engine.ready` is false, the Docker probe is ready with the reason `null`, and the Podman probe gives the reason `not_installed` and its message
- **AND** `postgres.provisioned` is false, `connection.ready` is false, and `license` is `null`

#### Scenario: The status asks no license

- **GIVEN** a license gate that is idle
- **WHEN** a client sends `GET /api/v1/setup`
- **THEN** the server makes no call to Nexus, and `license` is `null`

#### Scenario: The status names the sign-in providers

- **WHEN** a client sends `GET /api/v1/setup`
- **THEN** `signInProviders` gives `{ id: "openai", label: "OpenAI (Codex/GPT)" }` and `{ id: "claude", label: "Claude (Anthropic)" }`, in this order
- **AND** the sign-in route accepts each `id` of the list
