# Spec Delta

## Purpose

The setup model of the local server. It gives the gate that tells a machine that needs setup from a failed boot. It also gives the setup status of each dependency, and the routes that set up the container engine and Postgres.

## ADDED Requirements

### Requirement: A boot attempt reads the setup gate first

Each boot attempt MUST read the setup gate before its first boot step, and the read MUST write nothing. The gate has the steps `engine`, `postgres`, `connection`, and `embedding`, in this order. When a step is missing, the attempt MUST end in the phase `setup_required`. Its `missing` gives the missing steps in order, and no boot step MUST run.

- `engine` is missing when the config selects no runtime. The gate does not probe the engine: a selected engine that does not answer fails the boot with `infra_unready`.
- `postgres` is missing when the compose file of the stack does not exist, or while a Postgres job runs.
- `connection` is missing in `cliproxy` mode when no provider credential file exists. It is never missing in `direct` mode, or when the `models` block is not valid. The boot then fails with `model_connection_invalid`.
- `embedding` is missing when the embedder does not resolve from the `embedding` config key. A fresh config has the mode `off`.

#### Scenario: A fresh machine needs setup

- **GIVEN** a data home with no config file, no compose file, and no provider credential
- **WHEN** the server starts
- **THEN** `GET /api/v1/server` gives the phase `setup_required` with `missing` set to `["engine", "postgres", "connection", "embedding"]`
- **AND** the config has no runtime, and no proxy config file exists

#### Scenario: A configured machine boots

- **GIVEN** a selected engine that answers, a compose file, a provider credential file, and the built-in local embedder
- **WHEN** the server starts
- **THEN** the attempt runs its boot steps, and the phase is never `setup_required`

#### Scenario: A configured engine that does not answer

- **GIVEN** a selected engine that does not answer, a compose file, and a provider credential file
- **WHEN** the server starts
- **THEN** the phase is `failed` with the reason `infra_unready`, not `setup_required`

#### Scenario: A models block that is not valid

- **GIVEN** a selected engine, a compose file, no provider credential, and a `models` block that is not valid
- **WHEN** the server starts
- **THEN** the phase is `failed` with the reason `model_connection_invalid`

#### Scenario: A direct connection passes the gate

- **GIVEN** a selected engine that answers, a compose file, and a `direct` model connection
- **WHEN** the server starts
- **THEN** `connection` is not missing

### Requirement: The setup_required phase gives the Postgres job

In the phase `setup_required`, `GET /api/v1/server` MUST give `missing` and `postgresJob`. `postgresJob` is the last Postgres job of the server process, or `null` when no job ran. A route that needs the runtime MUST answer 503 `unavailable` with `details.phase` set to `setup_required` and `details.step` set to `null`. The message MUST name the missing steps.

#### Scenario: A runtime route during setup

- **GIVEN** a server in the phase `setup_required`
- **WHEN** a client sends `GET /api/v1/analyses/a1/runs`
- **THEN** the server answers 503 `unavailable` with `details.phase` set to `setup_required` and `details.step` set to `null`

### Requirement: The setup status gives each dependency

`GET /api/v1/setup` MUST answer 200 with `engine`, `postgres`, `connection`, `embedding`, `images`, and `license`, in each phase. The read MUST write nothing, and it MUST NOT ask Nexus.

- `engine`: the selected runtime or `null`, `ready`, and each supported engine with its `id`, `label`, `ready`, and the `message` of an engine that does not answer.
- `postgres`: `provisioned` (the compose file exists), the resolved `settings` with no password, and the `job` or `null`.
- `connection`: the `mode`, the `provider`, and `ready`.
- `embedding`: the `mode`, `ready`, and the `message` of an embedder that does not resolve.
- `images`: the body of `GET /api/v1/sandbox`.
- `license`: the state of the license gate, or `null` before the first activation.

#### Scenario: The status of a fresh machine

- **GIVEN** a fresh data home, and Docker that answers and Podman that is not installed
- **WHEN** a client sends `GET /api/v1/setup`
- **THEN** `engine.selected` is `null`, `engine.ready` is false, the Docker probe is ready, and the Podman probe gives its message
- **AND** `postgres.provisioned` is false, `connection.ready` is false, and `license` is `null`

#### Scenario: The status asks no license

- **GIVEN** a license gate that is idle
- **WHEN** a client sends `GET /api/v1/setup`
- **THEN** the server makes no call to Nexus, and `license` is `null`

### Requirement: The engine route selects an engine that answers

`PUT /api/v1/setup/engine` MUST take `{runtime}`, a supported runtime id. It MUST probe only that engine, with no fallback to a different engine. An engine that answers and can run the sandbox MUST become the runtime of the config. The route MUST answer 200 with the engine status, and then start a boot attempt.

The route MUST answer 400 `validation_error` for an unknown runtime. It MUST answer 409 `conflict` and write nothing in these cases: the phase is `starting` or `ready`, a Postgres job runs, the engine does not answer, or the engine cannot run the sandbox. The message MUST give the reason of the engine.

#### Scenario: A choice of an engine that answers

- **GIVEN** a server in `setup_required` with `engine` missing, and Podman that answers
- **WHEN** a client sends `PUT /api/v1/setup/engine` with `{"runtime": "podman"}`
- **THEN** the server answers 200, the config selects `podman`, and the server starts a boot attempt

#### Scenario: An engine that does not answer

- **GIVEN** Docker that is installed but not started
- **WHEN** a client sends `PUT /api/v1/setup/engine` with `{"runtime": "docker"}`
- **THEN** the server answers 409 `conflict` with the remedy of Docker, and the config is not changed

#### Scenario: No engine change while the runtime is ready

- **GIVEN** a server in the phase `ready`
- **WHEN** a client sends `PUT /api/v1/setup/engine`
- **THEN** the server answers 409 `conflict`, and the config is not changed

### Requirement: The Postgres route runs the Postgres steps in the background

`POST /api/v1/setup/postgres` MUST take the `postgres` block of the setup answers: `host`, `port`, `database`, `user`, and `password`, each optional. An absent field keeps its current value. The route MUST start a Postgres job and answer 202 with the Postgres status.

The job MUST run the steps `settings`, `compose_file`, `images`, `containers`, and `database`, in this order. `settings` saves the answered fields with the rules of the batch setup. An absent field keeps its current value. `images` pulls only the missing images of the stack, and it gives the byte progress of the boot pull. `database` waits for Postgres, makes the database, and installs pgvector. A job that succeeds MUST start a boot attempt. A job that fails MUST give the failed step and the message. The phase does not change while a job runs: a job can start in `setup_required` or in `failed`.

The route MUST answer 400 `validation_error` for a bad field and for a reserved channel port. It MUST answer 409 `conflict` when the phase is `starting` or `ready`, when a Postgres job runs, or when no selected engine answers.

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
- **AND** the job starts no boot attempt, and a later `POST /api/v1/server/boot` runs the compose steps of the boot, which report their own fault

#### Scenario: A second job

- **GIVEN** a Postgres job that runs
- **WHEN** a client sends `POST /api/v1/setup/postgres`
- **THEN** the server answers 409 `conflict`

#### Scenario: A reserved port

- **WHEN** a client sends `POST /api/v1/setup/postgres` with the port of the other build channel
- **THEN** the server answers 400 `validation_error`, and the config is not changed

### Requirement: Setup and the routes share one implementation of each step

The engine choice and the Postgres steps of `inflexa setup` MUST run the same logic as the engine route and the Postgres route. Thus an answered `--runtime` and the engine route refuse the same engines, and `--postgres-*` answers and the Postgres route save the same config.

#### Scenario: The same refusal

- **GIVEN** Docker in rootless mode
- **WHEN** `inflexa setup --yes --runtime docker` runs, and a client sends `PUT /api/v1/setup/engine` with `{"runtime": "docker"}`
- **THEN** each one refuses Docker with the same message

### Requirement: A settings change starts a boot attempt

After `PATCH /api/v1/settings` saves its change, the server MUST start a boot attempt. The attempt does nothing in `starting` and in `ready`. Thus the embedding step of the setup, and each other settings fix of a failed boot, boots the server with no restart of the process.

#### Scenario: The built-in local embedder finishes the setup

- **GIVEN** a server in `setup_required` with only `embedding` missing
- **WHEN** a client sends `PATCH /api/v1/settings` with the mode `local` and the `builtinModelPath` of the settings
- **THEN** the server answers 200, and it starts a boot attempt that reads the gate again
- **AND** the `embedder` step of the boot acquires the built-in model when it is not on disk

#### Scenario: A settings change after ready

- **GIVEN** a server in the phase `ready`
- **WHEN** a client sends `PATCH /api/v1/settings`
- **THEN** the server saves the change, and no boot attempt starts
