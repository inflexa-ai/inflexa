# Delta: harness-embedder-exports

## ADDED Requirements

### Requirement: The contracts load no other module of the harness

A module of `src/contracts/` MUST NOT load a module of the harness outside `src/contracts/`. It MAY import a type from outside. The shared import pipeline, `contracts/customization-import`, is the one exception. Another contract MUST NOT load it.

#### Scenario: A web app loads a contract

- **WHEN** a web app loads each contract but the import pipeline
- **THEN** it loads no module of the harness outside `contracts/`
