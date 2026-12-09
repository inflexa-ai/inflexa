## MODIFIED Requirements

### Requirement: A boot attempt reads the setup gate first

Each boot attempt MUST read the setup gate before its first boot step, and the read MUST write nothing. The gate has the steps `engine`, `postgres`, `connection`, and `embedding`, in this order. When a step is missing, the attempt MUST end in the phase `setup_required`. Its `missing` gives the missing steps in order, and no boot step MUST run.

- `engine` is missing when the config selects no runtime, or while an engine selection runs. The gate does not probe the engine. The boot step `container_engine` starts a selected engine that does not run only for a start request (`container-runtime`). A fault there fails the boot with an engine code.
- `postgres` is missing when the compose file of the stack does not exist, while a Postgres job runs, or when a run of the Postgres steps started and did not finish, also after a restart of the server.
- `connection` is missing in `cliproxy` mode when no provider credential file exists. It is never missing in `direct` mode, or when the `models` block is not valid. The boot then fails with `model_connection_invalid`.
- `embedding` is missing when the embedder does not resolve from the `embedding` config key. A fresh config has the mode `off`.

Thus only the start request of Inflexa Pro after a complete setup starts an engine. A setup that is not complete, also a setup that started and did not finish, starts no engine: the setup status gives the engine that does not run, with its `reason` `not_running`.

#### Scenario: A fresh machine needs setup

- **GIVEN** a data home with no config file, no compose file, and no provider credential
- **WHEN** the server starts
- **THEN** `GET /api/v1/server` gives the phase `setup_required` with `missing` set to `["engine", "postgres", "connection", "embedding"]`
- **AND** the config has no runtime, and no proxy config file exists

#### Scenario: A configured machine boots

- **GIVEN** a selected engine that answers, a compose file, a provider credential file, and the built-in local embedder
- **WHEN** the server starts
- **THEN** the attempt runs its boot steps, and the phase is never `setup_required`

#### Scenario: A setup that is not complete starts no engine

- **GIVEN** macOS, a selected engine that does not run, and no compose file
- **WHEN** Inflexa Pro sends a start request
- **THEN** the phase is `setup_required` with `postgres` in `missing`, and no engine starts

#### Scenario: A Postgres job that did not finish starts no engine

- **GIVEN** macOS, a selected engine that does not run, a provider credential file, the built-in local embedder, and a compose file of a Postgres job that failed at the step `containers`
- **WHEN** the server starts again, and Inflexa Pro sends a start request
- **THEN** the phase is `setup_required` with `postgres` in `missing`, and no engine starts

#### Scenario: A configured engine that does not run starts

- **GIVEN** macOS, a selected engine that does not run, a compose file, and a provider credential file
- **WHEN** Inflexa Pro sends a start request
- **THEN** the step `container_engine` starts the engine, and the boot continues to the next step

#### Scenario: A configured engine that does not answer

- **GIVEN** a selected engine that does not run and that the boot cannot start, a compose file, and a provider credential file
- **WHEN** the server starts
- **THEN** the phase is `failed` with an engine code and the `engine`, not `setup_required`

#### Scenario: A models block that is not valid

- **GIVEN** a selected engine, a compose file, no provider credential, and a `models` block that is not valid
- **WHEN** the server starts
- **THEN** the phase is `failed` with the code `model_connection_invalid`

#### Scenario: A direct connection passes the gate

- **GIVEN** a selected engine that answers, a compose file, and a `direct` model connection
- **WHEN** the server starts
- **THEN** `connection` is not missing

### Requirement: The setup status gives each dependency

`GET /api/v1/setup` MUST answer 200 with `engine`, `postgres`, `connection`, `embedding`, `signInProviders`, `images`, and `license`, in each phase. The read MUST write nothing, and it MUST NOT ask Nexus.

- `engine`: the selected runtime or `null`, `ready`, and each supported engine with its `id`, `label`, `ready`, and for an engine that does not answer its `reason` (`not_installed`, `not_running`, or `denied`) and its `message`.
- `postgres`: `provisioned` (the Postgres steps finished: the compose file exists, and no run of the steps stopped before its end), the resolved `settings` with no password, and the `job` or `null`.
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

### Requirement: The Postgres route runs the Postgres steps in the background

`POST /api/v1/setup/postgres` MUST take the `postgres` block of the setup answers: `host`, `port`, `database`, `user`, and `password`, each optional. An absent field keeps its current value. The route MUST start a Postgres job and answer 202 with the Postgres status.

The job MUST run the steps `settings`, `compose_file`, `images`, `containers`, and `database`, in this order. `settings` saves the answered fields with the rules of the batch setup. An absent field keeps its current value. `images` pulls only the missing images of the stack, and it gives the byte progress of the boot pull. `database` waits for Postgres, makes the database, and installs pgvector. A job that succeeds MUST start a boot attempt. A job that fails MUST give the failed step and the message. The Postgres steps MUST count as finished only after a run succeeds: a run that fails, or a process that stops during a run, keeps `postgres` missing, also after a restart. The phase does not change while a job runs: a job can start in `setup_required` or in `failed`.

The route MUST answer 400 `validation_error` for a bad field and for a reserved channel port. A `user`, a `password`, or a `database` that holds a NUL character or a lone surrogate is a bad field, also for `PATCH /api/v1/settings` and for batch setup, because no environment variable of the container can hold it. The compose file MUST give each other value to the container exactly: a `$`, each control character, each line separator, and U+FFFE and U+FFFF are escapes. It MUST answer 409 `conflict` when the phase is `starting` or `ready`, when a Postgres job or an engine selection runs, or when no selected engine answers. A message of the route names the field of the request, never a command-line flag.

#### Scenario: The defaults

- **GIVEN** a fresh data home, and a server in `setup_required` with a selected engine that answers
- **WHEN** a client sends `POST /api/v1/setup/postgres` with `{}`
- **THEN** the server answers 202 with a running job, and the config has no `postgres` block
- **AND** at the end of the job the compose file exists, Postgres answers, and the server starts a boot attempt

#### Scenario: The progress of the job

- **GIVEN** a Postgres job that pulls the missing images of the stack
- **WHEN** a client sends `GET /api/v1/setup`
- **THEN** `postgres.job.step.id` is `images`, and `postgres.job.done` gives `settings` and `compose_file`

#### Scenario: A failed job

- **GIVEN** a Postgres job whose containers do not start
- **WHEN** the job ends
- **THEN** `postgres.job` is `failed` with `failedStep` set to `containers` and the message, and the phase stays `setup_required`
- **AND** the job starts no boot attempt, `postgres.provisioned` is false, and a later boot attempt ends in `setup_required` with `postgres` in `missing`, also after a restart of the server

#### Scenario: A second job

- **GIVEN** a Postgres job that runs
- **WHEN** a client sends `POST /api/v1/setup/postgres`
- **THEN** the server answers 409 `conflict`

#### Scenario: A reserved port

- **WHEN** a client sends `POST /api/v1/setup/postgres` with the port of the other build channel
- **THEN** the server answers 400 `validation_error`, and the config is not changed

#### Scenario: A password that no container can hold

- **WHEN** a client sends `POST /api/v1/setup/postgres` with a password that holds a NUL character
- **THEN** the server answers 400 `validation_error` that names the field `password`, and the config is not changed

#### Scenario: A password with a dollar sign

- **GIVEN** a Postgres job with the password `pa$word`
- **WHEN** the job writes the compose file
- **THEN** the file holds `pa$$word`, and the container gets the password `pa$word`
