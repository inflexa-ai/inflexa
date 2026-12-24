# Spec Delta

## ADDED Requirements

### Requirement: A test never reaches a stack of the developer

The preload SHALL give each test process a random stack name of its own and free ports, and a child process of a test SHALL NOT get a default name by accident. In a test, the CLI SHALL refuse each command of the container engine while the stack has a default name (`inflexa` or `inflexa-dev`). The same refusal SHALL hold while `COMPOSE_PROJECT_NAME` names a different project. It SHALL throw before the engine starts. The guard SHALL be off outside of a test.

#### Scenario: The process of a test

- **WHEN** `bun test` runs from `cli/`
- **THEN** the stack name starts with `inflexa-test-`, and it is not a default name

#### Scenario: An engine command on a default stack

- **GIVEN** a child of a test on the default stack of a development build or of a production build
- **WHEN** it runs `up`, `down`, or any other engine command
- **THEN** it fails with an error that names the stack, and no engine command runs

#### Scenario: A compose project of the environment

- **GIVEN** a child of a test with its own stack name, and `COMPOSE_PROJECT_NAME=inflexa-dev`
- **WHEN** it runs an engine command
- **THEN** it fails with an error that names `inflexa-dev`, and no engine command runs

#### Scenario: A person runs a command

- **GIVEN** a process that is no test, on a default stack
- **WHEN** it runs an engine command
- **THEN** the command runs

#### Scenario: An engine command on a stack of the test

- **GIVEN** a child of a test with its own stack name
- **WHEN** it runs an engine command
- **THEN** the command runs
