# tool-rerun-safety Specification

## Purpose
A tool call that runs again after a crash gives the same effect and the same result. A crash can come after the write of a tool and before the checkpoint of its step.

## Requirements

### Requirement: A tool call that writes keys its write by the call

A tool that writes MUST key its write by the step of its call. A tool that a script calls MUST also key its write by its call, because the calls of one script share the step of `run_script`. A second run of the same call MUST find the first write, and it MUST give the result of the first run. It MUST NOT write a second row, start a second run, or refuse its own earlier write.

#### Scenario: A rerun of execute_analysis

- **GIVEN** an `execute_analysis` call that launched its run, and then the host stopped before the checkpoint
- **WHEN** the call runs again
- **THEN** the call gives the same run id, and no second run starts

#### Scenario: A rerun of start_report_session

- **WHEN** a `start_report_session` call runs again after a crash
- **THEN** it gives the same child thread and the same chat part, and it does not answer `existing-session`

#### Scenario: A rerun of an authoring call

- **WHEN** an `add_block` call runs again after its block landed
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

### Requirement: Each call of a conversation has an id of its own

A provider makes the id of a tool call, and it can give one id again. The loop MUST rename a call whose id an earlier call of its transcript, of its reply, or of a declined reply of its run has. The new id MUST be the first free one of the ids that count on from the number at the end of the id of the provider, for example `call_1` after `call_0`. An id with no number at its end MUST count from `-2`. The loop MUST NOT rename a different call. The call, its result, its approval, and its events MUST have the same id. The loop MUST give the ids in the order of the complete calls, because a checkpoint has only this order. A call of a cut reply that stays in the transcript has its id too. A replay MUST give the same ids again. A series of requests that ran before an upgrade to this rule MUST keep the ids of the provider.

The transcript of a later turn can miss an old call after a compaction, and it never has the calls of another thread. Thus the id of a call names the call only inside its turn.

#### Scenario: Two replies give one id

- **WHEN** a reply calls a tool with the id `call_0`, and a later reply of the turn calls it with the id `call_0`
- **THEN** the second call has the id `call_1`, each call runs, and each one gets its own result

#### Scenario: The inputs of two calls start in another order

- **GIVEN** a transcript with the call `a`
- **WHEN** a reply starts the inputs of the calls `a` and `a-2`, the call `a-2` is complete first, and the turn runs again after a crash
- **THEN** the call `a-2` keeps its id, and the call `a` has the id `a-3`, on each run

#### Scenario: Two sub-agent calls with one id

- **WHEN** two replies of a turn each start a sub-agent with the id `call_0`
- **THEN** two sub-agents run, and each call gets the report of its own sub-agent

#### Scenario: Two turns with one id

- **GIVEN** a transcript that has the call `call_0` of an earlier turn, an ad hoc `execute_analysis` call
- **WHEN** a later turn makes such a call with the id `call_0`
- **THEN** each call starts its own run

#### Scenario: A crash after two calls with one id

- **GIVEN** a turn that ran `call_0` and `call_1`, both with the id `call_0` of the provider
- **WHEN** the turn runs again after a crash
- **THEN** each call gets its stored result, and no tool runs again

#### Scenario: A reply that was cut had a call

- **GIVEN** a live reply that broke after a complete call `call_0`, which thus did not run
- **WHEN** the next reply calls a tool with the id `call_0`, and the turn runs again after a crash
- **THEN** the second call has the id `call_1` on each run

#### Scenario: A declined reply had a call

- **GIVEN** a reply with the call `call_0` that the provider declined, thus no message holds the call
- **WHEN** the fallback model calls a tool with the id `call_0`
- **THEN** this call has the id `call_1`

#### Scenario: An upgrade in the middle of a turn

- **GIVEN** a turn that made two calls with the id `call_0` before the upgrade, and the second one waits for an approval
- **WHEN** the turn runs again after the upgrade, and the person approves the call
- **THEN** the turn finds each of its steps under the name of the provider id, and the tool runs one time

### Requirement: A cut tool output and a usage record of a turn have stable keys

A workflow can run with no run frame. Then the reference of a cut tool output and the key of a usage record MUST come from the id of the workflow. A rerun of the call MUST give the same reference and the same key.

#### Scenario: A rerun of a long tool result in a chat turn

- **WHEN** a tool call of a chat turn with a long result runs again after a crash
- **THEN** the excerpt names the same reference, and the store holds one row for it
