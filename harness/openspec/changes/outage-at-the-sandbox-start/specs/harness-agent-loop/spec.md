## MODIFIED Requirements

### Requirement: A tool call record survives a replay

A tool result can carry a call record for process-local state. The loop MUST give each record to its tool after each round, in the order of the calls. This occurs on the first run and on each replay. The model MUST NOT read the record.

A failure of the host during a call ends the reply, and the work pauses. The durable step of the call MUST record that failure with the call record that the tool gives, thus a replay gives the same record and returns to the same wait. When a reply is cut, by a failure of the host, by a stop, or by a failed model request, the loop MUST also give the record of each call of the reply that settled before the cut, in the order of the calls. A cancel of the workflow MUST give no record.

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
