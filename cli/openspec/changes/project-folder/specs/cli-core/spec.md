## MODIFIED Requirements

### Requirement: Each action command declares its command kind

Every action command SHALL declare a command kind at its registration site, beside its agent policy. The kind states what the command needs from the local server:

- `instance` — the command is a client of the local server. Before its action runs, it SHALL connect to the server, or start one in the background when none answers (the `local-server` capability owns that connection).
- `machine` — the command prepares or controls the machine, its package store, or the server itself (`setup`, `up`, `down`, `upgrade`, `serve`, the `server` commands, the `store` commands other than `store link`, the `sandbox` commands, `sbom`, the `auth` login and logout). It SHALL run with no server check.
- `standalone` — a helper that reads a local file or prints a value (`prov verify-file`, `auth whoami`). It SHALL run with no server check.

An `instance` command can name options that make it a `machine` command for one run. With any of those options set, the run SHALL skip the server check; without them, it SHALL connect as an `instance` command. The dev `run` command uses this form: `--plan` boots its own runtime, and each other use is a client.

The `store` and `sandbox` commands other than `store link` SHALL stay `machine` or `standalone`. A cloud job runs them on a machine with no local server.

The server check SHALL run inside the action, not in a `preAction` hook. The dry classification of `run_inflexa` stops its parse in a `preAction` hook of the root. An ancestor hook fires before that stop, thus a check in a hook would run during each classification.

#### Scenario: An instance command finds the server before its action

- **WHEN** an `instance` command runs
- **THEN** the server check runs first, and the action runs only after a server answers

#### Scenario: A machine or standalone command runs with no server

- **WHEN** `inflexa store ls`, `inflexa sandbox status`, or `inflexa prov verify-file <path>` runs while no server runs
- **THEN** the command runs, and no server starts

#### Scenario: A machine option skips the check for one run

- **WHEN** the dev `inflexa run --plan <file>` runs
- **THEN** no server check runs, and `inflexa run --status` still connects to the server

#### Scenario: A dry classification never reaches the server check

- **WHEN** the `run_inflexa` classifier parses an argv that resolves to an `instance` command
- **THEN** the classification ends in its `preAction` hook, and no server check runs
