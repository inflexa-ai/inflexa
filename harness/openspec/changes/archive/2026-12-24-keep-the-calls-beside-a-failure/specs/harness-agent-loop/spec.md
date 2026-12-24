## MODIFIED Requirements

### Requirement: Each unanswered tool call gets a not-run result at each exit

At each exit of the loop, each tool call of the run with no result MUST get an error result. The result states that the turn ended before the call ran. The loop MUST NOT run the call, and it MUST NOT remove a message. The exits include a stop, an abort, a denial, the step cap, a reply cut at the output limit, and a throw. A promoted call is not an unanswered call. It keeps its placeholder result.

A call that started and gave no result MUST get a result that says that the call was stopped, that nobody knows if it finished, and that the model must look before it runs the call again. The model MUST NOT read such a call as a call that did not run. A call that met a failure of the host keeps the not-run result.

#### Scenario: A reply cut at the output limit leaves no unanswered call

- **GIVEN** a reply that the output limit cut, with a complete tool call that did not run
- **WHEN** the run ends
- **THEN** the call has a not-run result, and the next request of the conversation is valid

#### Scenario: A promoted call keeps its placeholder at the exit

- **GIVEN** a turn with a promoted call
- **WHEN** the turn ends
- **THEN** the call keeps its placeholder result, and no not-run result is added for it

### Requirement: A tool call record survives a replay

A tool result can carry a call record for process-local state. The loop MUST give each record to its tool after each round, in the order of the calls. This occurs on the first run and on each replay. The model MUST NOT read the record.

A failure of the host during a call ends the reply, and the work pauses. The durable step of the call MUST record that failure with the call record that the tool gives, thus a replay gives the same record and returns to the same wait. When a failure of the host cuts a reply, the loop MUST wait until each call of the reply that started ended. This wait has no limit. When the caller aborts, for example at a stop of a person or at a time limit, the loop MUST wait for these calls for at most 5 seconds. Then the loop MUST give the record of each call that completed, in the order of the calls, and the work pauses or ends only after that. A cancel of the workflow MUST give no record, also a cancel that comes after a failure of the host, and it MUST end the wait at once. A call that waits for its turn behind another call MUST NOT start after the cut, and not after a cancel of the workflow.

When more than one call of a reply meets a failure of the host, the first of them in the order of the calls MUST give the cause of the pause, on the first run and on each replay. A refused access with no `suspend` MUST fail the work, also beside a failure that the work waits for. When the step of a call cannot be stored, the work MUST fail, and it MUST NOT pause.

#### Scenario: The lineage of a replayed exec is folded

- **GIVEN** a step workflow that recovers after an `execute_command` call completed
- **WHEN** the replay returns the recorded result
- **THEN** the tool folds the record of the call, as on the first run

#### Scenario: A call completes beside a call that meets an outage

- **GIVEN** a reply with two calls, where the first call completes with a call record and the second call meets `HostOutage`
- **WHEN** the work pauses
- **THEN** the tool of the first call got its record before the wait

#### Scenario: A restart during the wait of a call with a record

- **GIVEN** work that waits because a call with a call record met `HostOutage`
- **WHEN** the host restarts
- **THEN** the tool gets the same record again, the body of the tool does not run again, and the work returns to the same wait

#### Scenario: A call completes after the failure of the host beside it

- **GIVEN** a reply with two calls, where the second call meets a failure of the host while the first call runs
- **WHEN** the first call completes after that failure
- **THEN** the work pauses after the end of the first call, its tool got its record, and the model reads its result
- **AND** the same is true after a crash during the pause

#### Scenario: A failure of the host stops the call beside it

- **GIVEN** a pause after a failure of the host whose abort stopped the call beside it
- **WHEN** the host restarts
- **THEN** the work returns to the same wait

#### Scenario: A call waits behind the call with the failure

- **GIVEN** a reply with two calls that run one after the other
- **WHEN** the first call meets a failure of the host
- **THEN** the second call does not start, and the model reads that it did not run

#### Scenario: Two calls meet different failures of the host

- **GIVEN** a reply where the first call meets `CredentialRefused` after the second call met `HostOutage`
- **WHEN** the work pauses
- **THEN** the cause of the pause is the one of the first call

#### Scenario: A cancel during the wait for a call

- **GIVEN** a call that ignores its signal beside a call that met a failure of the host
- **WHEN** the workflow is canceled
- **THEN** the run ends with the cancel, with no wait for the call and with no pause

#### Scenario: The step of the failed call is not stored

- **GIVEN** a call that met a failure of the host
- **WHEN** its step cannot be stored
- **THEN** the work fails with that error, and it does not pause

#### Scenario: A call ignores a stop

- **GIVEN** a call that ignores the abort signal
- **WHEN** a person stops the turn
- **THEN** the turn ends after at most 5 seconds of wait
- **AND** the model reads that the call started and that nobody knows if it finished
