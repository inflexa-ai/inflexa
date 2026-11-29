# Spec Delta

## MODIFIED Requirements

### Requirement: A stop uses the path of the kind of the work

The stop MUST use the path of the kind of the work:

- A turn: `chatTurns.stop` of the runtime.
- A run: a run canceler that the runtime makes with `createRunCanceler`, with the run charge, the run authorizer, and the provenance hook of the runtime.
- A data profile: `stopDataProfile` (see the `data-profile-init` capability).
- A background call: the stop of the call (see the `background-calls` capability).

#### Scenario: A stop of a paused run through the surface

- **GIVEN** a run whose step waits in `paused`
- **WHEN** a host calls `stop` with the run id
- **THEN** the result is `stopped` with the item of the run, the run row is `canceled`, and the list of the analysis is empty

#### Scenario: A stop of a paused profile through the surface

- **GIVEN** a data profile that waits in `paused`
- **WHEN** a host calls `stop` with the id of the profile workflow
- **THEN** the result is `stopped` with the item of the profile, and the profile row is `failed` with the error `DATA_PROFILE_STOPPED`

#### Scenario: A stop of a background call through the surface

- **GIVEN** a running background call
- **WHEN** a host calls `stop` with the id of the call
- **THEN** the result is `stopped` with the item of the call, the row of the call is `canceled`, and the inbox holds one `call.canceled` item

## ADDED Requirements

### Requirement: A background call is a kind of work

`WorkKind` MUST have the member `call`. `list` MUST give one item for each `running` background call of the analysis. The item holds the thread, the tool, the turn that promoted the call, and its start time. A promoted sub-agent that waits in a pause MUST list as a `call`, not as a turn. The list MUST also give, for each thread, whether an item waits for a person because the thread has no credential.

#### Scenario: A running call is active work

- **GIVEN** a promoted call whose turn ended
- **WHEN** a host lists the active work of the analysis
- **THEN** the list holds the call with the kind `call`, and it does not hold the ended turn

#### Scenario: A paused promoted sub-agent lists as a call

- **GIVEN** a promoted planner that waits in `paused` with the cause `credential`
- **WHEN** a host lists the active work of the analysis
- **THEN** the list holds one item with the kind `call` and the waiter of the planner

#### Scenario: A thread that waits for a person

- **GIVEN** a thread with a `new` wake item and no credential
- **WHEN** a host lists the active work of the analysis
- **THEN** the list reports that the thread waits for a person
