# Spec Delta

## ADDED Requirements

### Requirement: The server keeps the state of the workbench of an analysis

`GET {A}/workbench` MUST give the kept state of the workbench of the local user, `{ revision, format, state }`. With no kept state, it MUST give `{ revision: 0, format: null, state: null }`. `PUT {A}/workbench` MUST take `{ revision, format, state }`, store it, and answer 200 with `{ revision }`, 1 greater than before. The server MUST NOT read or change what `state` holds, and a write MUST NOT change the activity time of the analysis.

#### Scenario: A first write and a read

- **GIVEN** an analysis with no kept state
- **WHEN** a client reads, writes with `revision` 0, and reads again
- **THEN** the first read gives revision 0 with no state, the write gives revision 1, and the second read gives the written `format` and `state`

#### Scenario: A deleted analysis

- **GIVEN** an analysis with a kept state
- **WHEN** a person deletes the analysis
- **THEN** its kept state is deleted too, and a write that waits for the delete gets 404 `not_found` and stores nothing

#### Scenario: A write is no activity

- **WHEN** a client writes the state of the workbench
- **THEN** the activity time of the analysis stays the same

#### Scenario: The runtime is not ready

- **WHEN** a client reads or writes before the phase is `ready`
- **THEN** the server answers 503 `unavailable`

### Requirement: A refused write of the workbench stores nothing

`PUT {A}/workbench` MUST store nothing and answer as follows:

- 409 `stale_revision` when `revision` is not the one of the kept state, or not 0 when no state is kept. The body also has `revision`, the current one, 0 when no state is kept.
- 413 `body_too_large` for a `state` above the limit of the harness.
- 400 `validation_error` for a `state` that is not an object, a `state` with more levels than the limit of the harness, a `revision` that is not a whole number from 0 to 2147483647, or a `format` that is not a whole number of 32 bits.

#### Scenario: A stale window

- **GIVEN** two clients that read revision 1
- **WHEN** both write with `revision` 1
- **THEN** one write gives revision 2, the other one gets 409 `stale_revision` with `revision` 2, and the state of the first write stays

#### Scenario: A state that is too large

- **WHEN** a client writes a `state` above the limit of the harness
- **THEN** the server answers 413 `body_too_large`, and the kept state does not change

#### Scenario: A state that is no object

- **WHEN** a client writes a `state` that is a list, a text, or null
- **THEN** the server answers 400 `validation_error`

#### Scenario: A state that is too deep

- **WHEN** a client writes a `state` with more levels than the limit of the harness
- **THEN** the server answers 400 `validation_error`, and the kept state does not change
