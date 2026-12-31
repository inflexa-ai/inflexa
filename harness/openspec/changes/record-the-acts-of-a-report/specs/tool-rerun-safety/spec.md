## MODIFIED Requirements

### Requirement: A tool call that writes keys its write by the call

A tool that writes MUST key its write by its call. A tool that runs in the durable step of its call can use the step. Each other tool MUST use the turn and the id of the call, because a chat runs its calls outside the step. The id of a call of a script names the call in its script. The id of a call alone is no key, because two turns can have one id. A second run of the same call MUST find the first write, and it MUST give the result of the first run. It MUST NOT write a second row, start a second run, or refuse its own earlier write.

An edit of a report that a script makes has no key, because the second run of a script can take another path. It MUST run as a new edit.

A second run of a version or a preview looks at its sources again. When they changed after the first run, the answer MAY say what is true now. The write of the first run MUST stay.

#### Scenario: A rerun of execute_analysis

- **GIVEN** an `execute_analysis` call that launched its run, and then the host stopped before the checkpoint
- **WHEN** the call runs again
- **THEN** the call gives the same run id, and no second run starts

#### Scenario: A rerun of start_report_session

- **WHEN** a `start_report_session` call runs again after a crash
- **THEN** it gives the same child thread and the same chat part, and it does not answer `existing-session`

#### Scenario: A rerun of an authoring call

- **WHEN** an `add_block` call of the model runs again after its block landed
- **THEN** it gives its stored result, and it does not refuse its own block id

#### Scenario: Two edits of one script

- **WHEN** one script calls `add_block` two times with two blocks
- **THEN** both blocks land, and the second call does not give the stored result of the first

#### Scenario: A rerun of a memory edit

- **WHEN** an `update_working_memory` call that adds an entry runs again after a crash
- **THEN** the section holds the entry one time, and the call gives ok

#### Scenario: A rerun of record_report_version

- **WHEN** a `record_report_version` call runs again after a crash
- **THEN** it gives the same version, and the result does not say `replaced`

#### Scenario: A rerun in a chat turn

- **WHEN** a chat turn stops after a `start_report_session`, an `add_block`, a `remove_block`, or a `record_report_version` of the model landed, and then the turn recovers
- **THEN** there is one report session, one block, or one version, and the second run gives the result of the first one

#### Scenario: One call id in two turns

- **WHEN** two turns of a report session each derive a table, and the provider gave the two calls one id
- **THEN** the session has the two tables
