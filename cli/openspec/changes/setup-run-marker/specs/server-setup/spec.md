## MODIFIED Requirements

### Requirement: A boot attempt reads the setup gate first

Each boot attempt MUST read the setup gate before its first boot step, and the read MUST write nothing. The gate has the steps `terminal_setup`, `engine`, `postgres`, `connection`, and `embedding`, in this order. When a step is missing, the attempt MUST end in the phase `setup_required`. Its `missing` gives the missing steps in order, and no boot step MUST run.

- `terminal_setup` is missing while a live `inflexa setup` run holds its marker. The gate reads the marker before its first await.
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

## ADDED Requirements

### Requirement: An `inflexa setup` run and a boot do not overlap

`inflexa setup` writes settings that the boot reads: the engine, the proxy config, the model connection, Postgres, the models, the resources, and the embedder. A boot MUST NOT read these settings while a setup run writes them.

- Before its first write, the run MUST take its marker, then read the phase of a live server. The marker is the instance lock `setup-run`. It records the pid, the machine id, and the start token of the process of the run.
- The run MUST stop with exit code 1, and remove its marker, when the server is in `starting`, when a live server does not answer, or when a live run holds the marker. The message names the reason. The run writes no setting.
- The gate MUST read a marker whose process is gone as no run: a dead pid, or a pid whose start token differs.
- The run MUST remove its marker at each exit: its end, a failure, a cancel of a prompt, and SIGINT. On SIGINT, the run exits with 130.
- A server in `setup_required` with `terminal_setup` in `missing` MUST start a boot attempt when it reads no live run, also when no client asks.
- A route that needs the runtime MUST answer 503 with a message that names the run, and says that the server boots when the run ends.
- The text that a GUI writes for `terminal_setup` MUST NOT tell a person to run a terminal command: the step ends with the run, and no action of the GUI ends it.

#### Scenario: A setup run does not start while the server boots

- **GIVEN** a server in `starting`
- **WHEN** a person runs `inflexa setup --yes --embeddings off`
- **THEN** the command exits 1 with a message that the server boots
- **AND** the config does not change, and no marker stays

#### Scenario: A boot during a setup run waits for its end

- **GIVEN** a live `inflexa setup` run that holds its marker, and a machine whose setup is complete
- **WHEN** a boot attempt starts
- **THEN** the phase is `setup_required` with `missing` set to `["terminal_setup"]`, and no boot step runs
- **AND** when the run ends, the server starts a boot attempt, and the phase becomes `ready`

#### Scenario: A marker of a run that is gone does not hold the boot

- **GIVEN** a marker whose pid is dead, or whose pid now names a process with a different start
- **WHEN** a boot attempt reads the gate
- **THEN** `terminal_setup` is not missing

#### Scenario: Ctrl+C removes the marker

- **GIVEN** an `inflexa setup` run that holds its marker and waits for the answer of a server
- **WHEN** the person pushes Ctrl+C
- **THEN** the run exits with 130, and the marker does not exist
