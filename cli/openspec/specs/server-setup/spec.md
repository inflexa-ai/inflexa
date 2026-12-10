# server-setup Specification

## Purpose
The setup model of the local server. It gives the gate that tells a machine that needs setup from a failed boot. It also gives the setup status of each dependency, and the routes that set up the container engine and Postgres.

## Requirements

### Requirement: A boot attempt reads the setup gate first

Each boot attempt MUST read the setup gate before its first boot step, and the read MUST write nothing. The gate has the steps `terminal_setup`, `engine`, `postgres`, `connection`, `models`, and `embedding`, in this order. When a step is missing, the attempt MUST end in the phase `setup_required`. Its `missing` gives the missing steps in order, and no boot step MUST run.

- `terminal_setup` is missing while a live `inflexa setup` run holds its marker. The gate reads the marker before its first await. Then `missing` is `["terminal_setup"]` alone, because the other reads would read settings that the run writes.
- `engine` is missing when the config selects no runtime, or while an engine selection runs. The gate does not probe the engine. The boot step `container_engine` starts a selected engine that does not run only for a start request (`container-runtime`). A fault there fails the boot with an engine code.
- `postgres` is missing when the compose file of the stack does not exist, while a Postgres job runs, or when a run of the Postgres steps started and did not finish, also after a restart of the server.
- `connection` is missing in `cliproxy` mode when no provider credential file exists. It is never missing in `direct` mode, or when the `models` block is not valid. The boot then fails with `model_connection_invalid`.
- `models` is missing when an agent has no saved choice (`agent-model-selection`), for each connection type. It is never missing when the `models` block or the `harness` block is not valid, because the boot then fails with a code that names the field.
- `embedding` is missing when the embedder does not resolve from the `embedding` config key. A fresh config has the mode `off`.

Thus only the start request of Inflexa Pro after a complete setup starts an engine. A setup that is not complete, also a setup that started and did not finish, starts no engine: the setup status gives the engine that does not run, with its `reason` `not_running`.

#### Scenario: A fresh machine needs setup

- **GIVEN** a data home with no config file, no compose file, and no provider credential
- **WHEN** the server starts
- **THEN** `GET /api/v1/server` gives the phase `setup_required` with `missing` set to `["engine", "postgres", "connection", "models", "embedding"]`
- **AND** the config has no runtime, and no proxy config file exists

#### Scenario: A configured machine boots

- **GIVEN** a selected engine that answers, a compose file, a provider credential file, a saved choice of each agent, and the built-in local embedder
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

- **GIVEN** macOS, a selected engine that does not run, and each setup step complete
- **WHEN** Inflexa Pro sends a start request
- **THEN** the step `container_engine` starts the engine, and the boot continues to the next step

#### Scenario: A configured engine that does not answer

- **GIVEN** a selected engine that does not run and that the boot cannot start, and each setup step complete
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

#### Scenario: The boot waits for the models

- **GIVEN** a machine whose other setup steps are complete, with a cliproxy or a direct connection, and no saved choice of the `sandbox` agent
- **WHEN** the server starts
- **THEN** the phase is `setup_required` with `missing` set to `["models"]`, and no boot step runs

#### Scenario: Auto passes the gate

- **GIVEN** a cliproxy connection, and the saved choice Auto of each agent
- **WHEN** a boot attempt reads the gate
- **THEN** `models` is not missing

### Requirement: The setup_required phase gives the Postgres job

In the phase `setup_required`, `GET /api/v1/server` MUST give `missing` and `postgresJob`. `postgresJob` is the last Postgres job of the server process, or `null` when no job ran. A route that needs the runtime MUST answer 503 `unavailable` with `details.phase` set to `setup_required` and `details.step` set to `null`. The message MUST name the missing steps.

#### Scenario: A runtime route during setup

- **GIVEN** a server in the phase `setup_required`
- **WHEN** a client sends `GET /api/v1/analyses/a1/runs`
- **THEN** the server answers 503 `unavailable` with `details.phase` set to `setup_required` and `details.step` set to `null`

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

### Requirement: The engine route selects an engine that answers

`PUT /api/v1/setup/engine` MUST take `{runtime}`, a supported runtime id. It MUST probe only that engine, with no fallback to a different engine. An engine that answers and can run the sandbox MUST become the runtime of the config. The route MUST answer 200 with the engine status, and then start a boot attempt.

The route MUST answer 400 `validation_error` for an unknown runtime. It MUST answer 409 `conflict` and write nothing in these cases: the phase is `starting` or `ready`, a Postgres job or a different engine selection runs, the engine does not answer, or the engine cannot run the sandbox. For an engine that does not answer or cannot run the sandbox, the message MUST give the remedy of the engine, and `details.reason` MUST give the reason: `not_installed`, `not_running`, `denied`, or `sandbox_unsupported`.

#### Scenario: A choice of an engine that answers

- **GIVEN** a server in `setup_required` with `engine` missing, and Podman that answers
- **WHEN** a client sends `PUT /api/v1/setup/engine` with `{"runtime": "podman"}`
- **THEN** the server answers 200, the config selects `podman`, and the server starts a boot attempt

#### Scenario: An engine that does not answer

- **GIVEN** Docker that is installed but not started
- **WHEN** a client sends `PUT /api/v1/setup/engine` with `{"runtime": "docker"}`
- **THEN** the server answers 409 `conflict` with the remedy of Docker and `details.reason` set to `not_running`, and the config is not changed

#### Scenario: No engine change while the runtime is ready

- **GIVEN** a server in the phase `ready`
- **WHEN** a client sends `PUT /api/v1/setup/engine`
- **THEN** the server answers 409 `conflict`, and the config is not changed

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

### Requirement: Setup and the routes share one implementation of each step

The engine choice and the Postgres steps of `inflexa setup` MUST run the same logic as the engine route and the Postgres route. Thus an answered `--runtime` and the engine route refuse the same engines, and `--postgres-*` answers and the Postgres route save the same config.

#### Scenario: The same refusal

- **GIVEN** Docker in rootless mode
- **WHEN** `inflexa setup --yes --runtime docker` runs, and a client sends `PUT /api/v1/setup/engine` with `{"runtime": "docker"}`
- **THEN** each one refuses Docker with the same message

### Requirement: A settings change starts a boot attempt

After `PATCH /api/v1/settings` saves its change, the server MUST start a boot attempt. A patch of `runtime` or `postgres` MUST answer 409 `conflict` while an engine selection, a Postgres job, or a start of the proxy runs. A patch of `runtime`, `postgres`, or `embedding` MUST answer 409 `conflict` while the phase is `starting`, because the boot reads the engine selection, the Postgres settings, and the embedding backend. A refused patch MUST write no config. The attempt does nothing in `starting` and in `ready`. Thus the embedding step of the setup, and each other settings fix of a failed boot, boots the server with no restart of the process.

#### Scenario: The built-in local embedder finishes the setup

- **GIVEN** a server in `setup_required` with only `embedding` missing
- **WHEN** a client sends `PATCH /api/v1/settings` with the mode `local` and the `builtinModelPath` of the settings
- **THEN** the server answers 200, and it starts a boot attempt that reads the gate again
- **AND** the `embedder` step of the boot acquires the built-in model when it is not on disk

#### Scenario: A settings change after ready

- **GIVEN** a server in the phase `ready`
- **WHEN** a client sends `PATCH /api/v1/settings`
- **THEN** the server saves the change, and no boot attempt starts

#### Scenario: A change of a setting that the boot reads, while the server boots

- **GIVEN** a server in the phase `starting`
- **WHEN** a client sends `PATCH /api/v1/settings` with `runtime`, with `postgres`, or with `embedding`
- **THEN** the server answers 409 `conflict`, and the config does not change

#### Scenario: A boot that starts during the host lookup

- **GIVEN** a server in the phase `setup_required`
- **WHEN** a client sends `PATCH /api/v1/settings` with an `api-key` base URL, and a boot attempt starts during the lookup of the host
- **THEN** the server answers 409 `conflict`, and the config does not change

#### Scenario: Telemetry while the server boots

- **GIVEN** a server in the phase `starting`
- **WHEN** a client sends `PATCH /api/v1/settings` with only `telemetry`
- **THEN** the server answers 200 and saves the change

#### Scenario: An engine change after the boot ends

- **GIVEN** a server in the phase `failed` or `ready`
- **WHEN** a client sends `PATCH /api/v1/settings` with `runtime`
- **THEN** the server answers 200 and saves the selection

### Requirement: An agent model change waits for the end of the boot

`PUT /api/v1/agents/:role` MUST answer 409 `conflict` while the phase is `starting`, because the boot reads `models.agents` and `models.efforts` one time. A refused request MUST write no config. The route MUST read the phase after its model check, because a boot can start during the check. It MUST also read the connection again: when the check ran on a different mode, provider, or endpoint, the route MUST answer 409 `conflict` and write no config. In `setup_required` with `models` in `missing`, a save after which each agent has a choice MUST start a boot attempt. That attempt is no start request, thus it starts no engine, the same as the attempt after a settings change. An earlier save MUST NOT start one, because the route refuses the next agent in `starting`. In each other phase, a save MUST start no boot attempt. A route that changes a setting that the boot does not read MUST NOT refuse in `starting`: `PUT /api/v1/catalog/roles/:role` saves the choice, because the agent catalog reads `roles` at each use.

#### Scenario: An agent model change while the server boots

- **GIVEN** a server in the phase `starting`
- **WHEN** a client sends `PUT /api/v1/agents/:role` with a model and an effort
- **THEN** the server answers 409 `conflict`, and the config does not change

#### Scenario: A boot that starts during the model check

- **GIVEN** a server in the phase `setup_required`
- **WHEN** a client sends `PUT /api/v1/agents/:role`, and a boot attempt starts during the model check
- **THEN** the server answers 409 `conflict`, and the config does not change

#### Scenario: A role choice while the server boots

- **GIVEN** a server in the phase `starting`
- **WHEN** a person runs `inflexa agent use <id>` or `inflexa agent clone <id> <new-id> --use`
- **THEN** the command makes the agent the active agent of its role

#### Scenario: The last choice starts the boot

- **GIVEN** a server in `setup_required` with `models` missing, and no saved choice
- **WHEN** a client saves the `conversation` agent, and then the `sandbox` agent
- **THEN** the first save starts no boot attempt, and the second save starts one

#### Scenario: A connection change during the model check

- **GIVEN** a server in the phase `setup_required`
- **WHEN** a client sends `PUT /api/v1/agents/:role`, and the saved connection changes to a different endpoint during the model check
- **THEN** the server answers 409 `conflict`, and `models.agents` does not change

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

### Requirement: An `inflexa setup` run and a boot do not overlap

`inflexa setup` writes settings that the boot reads: the engine, the proxy config, the model connection, Postgres, the models, the resources, and the embedder. A boot MUST NOT read these settings while a setup run writes them.

- Before its first write, the run MUST take its marker, then read the phase of a live server. The marker is the instance lock `setup-run`. It records the pid, the machine id, and the start token of the process of the run.
- The run MUST stop with exit code 1, and remove its marker, when its marker cannot be written, or when a live run holds the marker. The message names the reason. The run writes no setting.
- The run MUST also stop when the server is in `starting`, runs a setup step, or speaks a different API version. A setup step is an engine selection, a Postgres job, or a start of the proxy for the listing of the models, from its first check to its end. `GET /api/v1/server` and the 202 body of `POST /api/v1/server/boot` MUST give `setupBusy` in each phase except `ready`: true while a setup step runs. A server in `ready` runs no setup step. It MUST stop when the state of a live server is not known: a server that does not answer, a discovery file that cannot be read, a server of a different host, and a listener that refuses the probe while the pid of the file lives.
- While a live run holds the marker, each server route that writes a setting that the boot reads MUST answer 409 `conflict` and write nothing: the engine route, the Postgres route, the connection routes, `PATCH /api/v1/settings` with `runtime`, `postgres`, or `embedding`, and `PUT /api/v1/agents/:role`. The message names no command.
- An engine selection and a Postgres job MUST read the marker again after their probes, just before their first write. A live run then stops the step, and the step writes nothing: the selection answers 409 `conflict`, and the job fails at the step `settings` with the message of the 409. A run and a step that start at the same time can both stop. Each message tells the person to try again.
- The gate MUST read a marker whose process is gone as no run: a dead pid, or a pid whose start token differs.
- The run MUST remove its marker at each exit: its end, a failure, a cancel of a prompt, and SIGINT. On SIGINT, the run exits with 130.
- A server in `setup_required` with `terminal_setup` in `missing` MUST start a boot attempt when it reads no live run, also when no client asks. That attempt carries no start request: a client that wants the engine started sends its start request again.
- A route that needs the runtime MUST answer 503 with a message that names the run, and says that the server boots when the run ends. The message gives no command to run.
- The text that a GUI writes for `terminal_setup` MUST NOT tell a person to run a terminal command: the step ends with the run, and no action of the GUI ends it.

#### Scenario: A setup run does not start while the server boots

- **GIVEN** a server in `starting`
- **WHEN** a person runs `inflexa setup --yes --embeddings off`
- **THEN** the command exits 1 with a message that the server boots
- **AND** the config does not change, and no marker stays

#### Scenario: A setup run does not start while a setup step of the server runs

- **GIVEN** a server in `setup_required` or `failed` that runs a Postgres job, with `setupBusy` set to true
- **WHEN** a person runs `inflexa setup`
- **THEN** the command exits 1 with a message that the server runs a setup step
- **AND** the config does not change, and no marker stays

#### Scenario: A server setup step does not write during a setup run

- **GIVEN** an engine selection or a Postgres job that probes the engine
- **WHEN** a live `inflexa setup` run holds its marker when the probe ends
- **THEN** the step writes no config: the selection answers 409 `conflict`, and the job fails at the step `settings`

#### Scenario: A boot during a setup run waits for its end

- **GIVEN** a live `inflexa setup` run that holds its marker, and a machine whose setup is complete
- **WHEN** a boot attempt starts
- **THEN** the phase is `setup_required` with `missing` set to `["terminal_setup"]`, and no boot step runs
- **AND** when the run ends, the server starts a boot attempt, and the phase becomes `ready`

#### Scenario: A marker of a run that is gone does not hold the boot

- **GIVEN** a marker whose pid is dead, or whose pid now names a process with a different start
- **WHEN** a boot attempt reads the gate
- **THEN** `terminal_setup` is not missing

#### Scenario: A server route waits for the end of a setup run

- **GIVEN** a live `inflexa setup` run that holds its marker, and a server in `setup_required`
- **WHEN** a client sends `PUT /api/v1/setup/engine`
- **THEN** the answer is 409 `conflict`, and the config does not change

#### Scenario: Ctrl+C removes the marker

- **GIVEN** an `inflexa setup` run that holds its marker and waits for the answer of a server
- **WHEN** the person pushes Ctrl+C
- **THEN** the run exits with 130, and the marker does not exist

### Requirement: The listing of the setup waits for the proxy

In the phase `setup_required` with no step before `models` in `missing`, `GET /api/v1/models` of a cliproxy connection MUST give the models of the proxy also when the proxy restarts or does not run. When the first listing finds no models, or gets no answer, the server MUST start the stack if the proxy does not run. Then it MUST read the listing again until it gives models, for at most 10 s. One read, also the first one, MUST NOT get more than 3 s, because a proxy that restarts can accept a connection and stay silent. A read that cannot end in the 10 s MUST NOT start. After that time, the answer is the failure of the last listing. Requests at the same time MUST share one start.

The start MUST pull no image and start no engine, and each engine command of it MUST have a limit, which also ends each child of the command. On Windows, which has no process group, the limit ends only the command, and the answer still comes at the limit. An engine that does not say in that limit if a Postgres of a different data root runs MUST stop the start. When the start cannot run or fails, the answer MUST be `models: null` at once, with the reason of the start.

The start MUST NOT overlap other work on the stack:

- It MUST NOT start while an engine selection, a Postgres job, or an `inflexa setup` run works, while the server stops, or in a different phase.
- It MUST read that state and the mode of the connection again after its engine reads, just before its first write. When one of them changed, it MUST write nothing.
- An engine selection, a Postgres job, and a boot attempt that begin during the start MUST wait for its end. A connection change does not wait, because its boot attempt waits and then writes the compose file of the new mode.
- The start MUST count as a setup step for `setupBusy`, and for a patch of `runtime` or `postgres`.

#### Scenario: The listing right after a sign-in

- **GIVEN** a sign-in that restarted the proxy, whose first listing gives no models
- **WHEN** a client sends `GET /api/v1/models`
- **THEN** the answer gives the models of the proxy

#### Scenario: A proxy that does not run

- **GIVEN** a server in `setup_required` with only `models` missing, and a stack that `inflexa down` stopped
- **WHEN** a client sends `GET /api/v1/models`
- **THEN** the server starts the stack, and the answer gives the models of the proxy

#### Scenario: A proxy that gives no models

- **GIVEN** a proxy that lists no models for 10 s
- **WHEN** a client sends `GET /api/v1/models`
- **THEN** the answer is `models: null` with the reason, and the client offers a free-text id

#### Scenario: A proxy that accepts and stays silent

- **GIVEN** a proxy that accepts each connection and gives no answer
- **WHEN** a client sends `GET /api/v1/models`
- **THEN** the answer is `models: null`, and its reason says that the endpoint gave no answer within 3 s

#### Scenario: A proxy that cannot start

- **GIVEN** a proxy that does not run, and an engine that does not answer or that does not hold an image of the stack
- **WHEN** a client sends `GET /api/v1/models`
- **THEN** the answer is `models: null` at once, with the reason of the engine or the name of the image, and no compose file is written

#### Scenario: An earlier step is missing

- **GIVEN** a server in `setup_required` with `postgres` missing, also when a Postgres job failed after the last boot attempt
- **WHEN** a client sends `GET /api/v1/models`
- **THEN** no container starts, and no compose file is written

#### Scenario: A state that changes during the start

- **GIVEN** a listing that reads the engine before it starts the proxy
- **WHEN** an `inflexa setup` run takes its marker, the connection changes to `direct`, or the server stops
- **THEN** no container starts, and no compose file is written

#### Scenario: A boot attempt during the start

- **GIVEN** a listing that starts the proxy
- **WHEN** a client saves the last choice
- **THEN** the boot attempt waits for the end of the start, and then runs its first step
