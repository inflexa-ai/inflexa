# Spec Delta

## MODIFIED Requirements

### Requirement: The health answer counts the running execs

`GET /health` MUST answer HTTP 200 with `{ status: "ok", runningExecs: n }`. `n` is the count of the records with the status `running`. The lease reads `n` before an idle removal, thus a command that runs keeps its machine.

#### Scenario: A running command shows in the count

- **GIVEN** one command that runs
- **WHEN** a client calls `GET /health`
- **THEN** the answer is HTTP 200 with `runningExecs: 1`

#### Scenario: An idle server counts zero

- **GIVEN** a sandbox-server with no command that runs
- **WHEN** a client calls `GET /health`
- **THEN** the answer is HTTP 200 with `runningExecs: 0`
