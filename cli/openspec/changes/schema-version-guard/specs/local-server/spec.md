# Spec Delta

## ADDED Requirements

### Requirement: A detached start that fails gives the reason of its child

When the child of `inflexa server start` stops before it answers, the command MUST print what that child wrote to the server log as the reason, at most its last 4 KiB, with the path of the log. When the child wrote nothing, the command MUST give the exit code. An `instance` command, and the start of a server from the TUI, MUST show the same reason.

#### Scenario: A command meets a database of a newer CLI

- **GIVEN** a database above the newest migration, and no running server
- **WHEN** the person runs `inflexa project ls`
- **THEN** the command exits with status 1, its stderr names the two versions and `inflexa upgrade` with no stack trace, no server runs, and the bytes of the database do not change
