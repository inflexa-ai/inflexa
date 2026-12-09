## MODIFIED Requirements

### Requirement: The setup status gives each dependency

`GET /api/v1/setup` MUST answer 200 with `engine`, `postgres`, `connection`, `embedding`, `signInProviders`, `images`, and `license`, in each phase. The read MUST write nothing, and it MUST NOT ask Nexus.

- `engine`: the selected runtime or `null`, `ready`, and each supported engine with its `id`, `label`, `ready`, and for an engine that does not answer its `reason` (`not_installed`, `not_running`, or `denied`) and its `message`.
- `postgres`: `provisioned` (the compose file exists), the resolved `settings` with no password, and the `job` or `null`.
- `connection`: the `mode`, the `provider`, `ready`, `signIn`, and `email`. `signIn` is the account kind of a `cliproxy` connection, the `id` of its entry in `signInProviders`, or `null` for a `direct` connection and for a provider that no account kind records. It names the account kind of the configured provider also before a sign-in, thus a client reads `ready` to know if a credential is present. `email` is the email of the account of a sign-in when the credential of the provider names one, else `null`. An email that is not one address of at most 254 characters MUST read as `null`, because the proxy container writes the credential file.
- `signInProviders`: each account kind of the CLIProxyAPI sign-in, in the display order, with its `id`, its display name `label`, and its `account`, the kind of account at the vendor. The `id` is the `provider` of `POST /api/v1/setup/connection/sign-in`. The interactive setup MUST offer the account kinds in the same order.
- `embedding`: the `mode`, `ready`, and for an embedder that does not resolve the `reason` `not_configured` and its `message`.
- `images`: the body of `GET /api/v1/sandbox`.
- `license`: the state of the license gate, or `null` before the first activation.

A `reason` is for a GUI, which puts it in its own words. A `message` is for the TUI and the CLI, and its remedy can name a terminal command.

#### Scenario: The status of a fresh machine

- **GIVEN** a fresh data home, and Docker that answers and Podman that is not installed
- **WHEN** a client sends `GET /api/v1/setup`
- **THEN** `engine.selected` is `null`, `engine.ready` is false, the Docker probe is ready with the reason `null`, and the Podman probe gives the reason `not_installed` and its message
- **AND** `postgres.provisioned` is false, `connection.ready` is false, `connection.signIn` is `claude` (the account kind of the default provider), and `license` is `null`

#### Scenario: The status asks no license

- **GIVEN** a license gate that is idle
- **WHEN** a client sends `GET /api/v1/setup`
- **THEN** the server makes no call to Nexus, and `license` is `null`

#### Scenario: The status names the sign-in providers

- **WHEN** a client sends `GET /api/v1/setup`
- **THEN** `signInProviders` gives `{ id: "claude", label: "Claude", account: "Anthropic account" }` and `{ id: "openai", label: "OpenAI", account: "ChatGPT account" }`, in this order
- **AND** the sign-in route accepts each `id` of the list

#### Scenario: The status names the account of a sign-in

- **GIVEN** a cliproxy connection to `anthropic`, and a Claude credential of the proxy that names `dana@example.org`
- **WHEN** a client sends `GET /api/v1/setup`
- **THEN** `connection.signIn` is `claude`, and `connection.email` is `dana@example.org`
- **AND** a direct connection gives `signIn` `null` and `email` `null`, and a credential with no email gives `email` `null`

#### Scenario: An email of a bad shape is not given

- **GIVEN** a Claude credential of the proxy whose `email` is not an address, or is longer than 254 characters
- **WHEN** a client sends `GET /api/v1/setup`
- **THEN** `connection.email` is `null`

## ADDED Requirements

### Requirement: A failed Postgres job gives a reason code

A failed Postgres job MUST give `reason` beside its `message`. The reason is `{ type: "port_in_use", port }` when the step `containers` fails because a different program holds the Postgres port of the settings, and `port` is that port. Each other failure gives `null`, also a port of a different container. The server reads the cause from the output of the engine, in the form of Docker and of Podman. A GUI puts the reason in its own words.

#### Scenario: A port that a different program holds

- **GIVEN** a different program that holds the Postgres port 28432
- **WHEN** the Postgres job fails at the step `containers`
- **THEN** the job gives `failedStep` `containers` and `reason` `{ type: "port_in_use", port: 28432 }`

#### Scenario: A different failure has no reason code

- **WHEN** the Postgres job fails for a different cause, or a different program holds the port of a different container
- **THEN** the job gives `reason` `null` and the message

### Requirement: A done step `images` of the Postgres job gives its size

When the step `images` of a Postgres job ends after a pull whose total size was known, its entry in `done` MUST give `bytes`: the sum of the sizes of the pulled images. A step that pulled no image, or whose total was not known, MUST NOT give `bytes`. No other step gives it.

#### Scenario: The size of the downloaded images

- **GIVEN** a Postgres job that pulled 380 MB of missing images
- **WHEN** a client sends `GET /api/v1/setup` after the step `images` ends
- **THEN** the `done` entry of `images` gives `bytes` with the 380 MB
