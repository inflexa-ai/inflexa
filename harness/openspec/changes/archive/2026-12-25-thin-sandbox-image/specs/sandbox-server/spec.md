## ADDED Requirements

### Requirement: The entrypoint trusts no command of a mounted environment

The entrypoint SHALL take each command that it runs, and the exec server that it starts, from the system directories of the image, for each value of `PATH`. The exec server and its commands SHALL get the `PATH` that the container got.

#### Scenario: An environment with its own packet filter

- **GIVEN** a mounted `/opt/env` whose `bin` holds programs with the names of the commands of the entrypoint and of the exec server
- **WHEN** the container starts with the egress firewall
- **THEN** none of these programs runs, and a command cannot open an outbound connection

#### Scenario: The PATH of a command

- **WHEN** a command prints its `PATH`
- **THEN** it is the `PATH` of the container
