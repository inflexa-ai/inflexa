# Spec Delta

## MODIFIED Requirements

### Requirement: `inflexa down` stops the infrastructure containers

`inflexa down` SHALL stop and remove all compose-managed containers, SearXNG included, the shared network, and the container of the data reader. With `--delete-data`, it SHALL also delete the Postgres data directory and the proxy credentials directory, but only after the user types exactly "I understand" at a confirmation prompt. Non-interactive terminals SHALL decline the destructive confirmation.

`inflexa down` stops the Postgres of a live local server, which is the backend of each client. Thus it SHALL refuse while a local server runs, before any prompt and before any container work. It SHALL refuse in each of these cases:

- The discovery file of the channel names a server that answers.
- The discovery file names a process that lives but does not answer.
- No live discovery file exists, but a listener answers on the server port of the channel.

The refusal SHALL name `inflexa server stop` as the remedy.

#### Scenario: Stop containers

- **WHEN** `inflexa down` runs
- **THEN** `compose down` stops the compose-managed containers, SearXNG included, and removes the shared network

#### Scenario: A reader of a killed server

- **GIVEN** a container of the data reader that a killed server left
- **WHEN** `inflexa down` runs
- **THEN** the container of the data reader is removed

#### Scenario: Delete data with confirmation

- **WHEN** `inflexa down --delete-data` runs and the user types "I understand"
- **THEN** the containers are stopped, the Postgres data directory is deleted, and the proxy credentials directory is deleted

#### Scenario: Delete data rejected

- **WHEN** `inflexa down --delete-data` runs and the user does NOT type "I understand"
- **THEN** no data is deleted and the command aborts

#### Scenario: A running server refuses the stop

- **GIVEN** a local server that runs
- **WHEN** `inflexa down` runs
- **THEN** the command exits non-zero, names `inflexa server stop`, and no container stops
