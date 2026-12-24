## ADDED Requirements

### Requirement: An exec with no confirmation of the host holds its output

An exec whose lease gives the access of its work MUST ask for a new confirmation when the last one is 30 s old. It MUST ask before it gives the events of the poll. While the host confirms, the exec gives its events and its result with no change.

When the answer is an outage, the command MUST go on to its own time limit, and the exec MUST continue to poll and to ask each 30 s. This is the one exception to the rule that work goes on only with a confirmation of at most 30 s. Until the host confirms, the exec MUST give no event to `emit`, and it MUST NOT return or throw the end of the command. This is true for a result, a synthetic failure, a passed deadline, and a refused exec token. Thus nothing of the command reaches the step cache, the model, the stream, or the provenance.

When the command ended and the outage continues, the exec MUST wait for the host. The first answer after the outage decides. After a confirmation, the exec MUST give each held event one time and in order, and then the end of the command. After a refusal, the exec MUST throw the refusal, and the held output is lost. A cancel MUST end the exec at once, with no output.

The exec MUST hold the events of at most 16 Mi characters of poll answers. It MUST drop the oldest ones past that size, and log one warning.

#### Scenario: The output goes out after the outage

- **GIVEN** a command that gives an event and ends during an outage of the host
- **WHEN** the host confirms the access
- **THEN** no event and no result went out before the confirmation
- **AND** after it, each event goes out one time, and then the result

#### Scenario: The host refuses after the outage

- **GIVEN** a command that gives an event and ends during an outage of the host
- **WHEN** the host refuses the access
- **THEN** no event and no result goes out, and the exec throws the refusal

#### Scenario: A short outage while the command runs

- **GIVEN** a command that runs for longer than an outage of the host
- **WHEN** the host confirms the access while the command runs
- **THEN** the held events go out, and the later events go out with no delay

#### Scenario: A command that dies or passes its deadline during an outage

- **GIVEN** an outage of the host, and a machine that dies or a command that passes the deadline
- **WHEN** the exec finds the end of the command
- **THEN** the exec gives that end only after the host confirms

## MODIFIED Requirements

### Requirement: The exec submits, then polls the cursor endpoint

The exec MUST `POST /exec` with
`{ command, execId, cwd?, env?, timeoutSeconds?, stdoutByteCap, stderrByteCap }`.
A `202` is the ack. Any other status MUST throw, and the step fails.

Then the exec MUST poll `GET /exec/{execId}?since={cursor}` from cursor 0. A
response is `{ status, events, cursor, truncated?, result? }`, and `status` is one
of `running`, `completed`, and `failed`. The exec MUST wait 1.5 s after each of
the first 40 polls, and 10 s after each later poll. A check of the access of the
work can make a wait shorter.

The exec MUST give each event whose sequence number is above its local cursor to
`emit`, in sequence order, while the access of the work is confirmed. It MUST wait for each `emit` before the next poll. The
exec MUST apply this filter itself, because a response can hold events at or
below the cursor. The exec MUST return `result` when a response holds it.

A gap between the local cursor and the next sequence number shows that the ring
of the sandbox dropped events. The exec MUST log the gap as a warning and
continue. The terminal result, not the event stream, is the outcome of the exec.

A failed poll MUST NOT fail the exec. A network error, a timeout, a non-200
status, and a `404` are each a failed poll. The exec MUST continue to poll until
the deadline. The exec MUST compare the time with the deadline after a poll.
Thus the exec always polls one time more before it throws `ExecTimeoutError`.

The returned `ExecResult` MUST carry an optional `provenance` frame that mirrors
the completion payload of sandbox-server: `{ disabled, reads, writes, deletes }`,
and each entry is `{ path, layers }`. Each arm MUST have a default. Thus a result
with no frame parses, for example a synthetic failure.

#### Scenario: A poll gives the terminal result

- **GIVEN** an exec whose command completed
- **WHEN** the exec polls `GET /exec/{execId}?since={cursor}`
- **THEN** the response holds `result`, and the exec returns it

#### Scenario: Each new event reaches emit one time

- **GIVEN** an exec whose command makes events between two polls
- **WHEN** the exec polls with its last cursor
- **THEN** only the events above the cursor reach `emit`, and the cursor moves to the new high-water mark

#### Scenario: A repeated snapshot gives no event again

- **GIVEN** a response that holds events at or below the local cursor
- **WHEN** the exec reads it
- **THEN** only the events above the local cursor reach `emit`

#### Scenario: Events that the ring dropped give a warning

- **GIVEN** a response whose first sequence number leaves a gap above the local cursor
- **WHEN** the exec reads it
- **THEN** the exec logs a warning that names the lost range, and it continues

#### Scenario: A failed poll is not a failed exec

- **GIVEN** a poll that times out, that the sandbox refuses, or that gets a `404`
- **WHEN** the exec reads the outcome
- **THEN** the exec continues to poll until the deadline, and the step does not fail

#### Scenario: The deadline check polls one time more

- **GIVEN** an exec whose deadline is past
- **WHEN** the exec sees the deadline
- **THEN** it polled one time after the deadline, and it returns the result of that poll when the poll holds one
- **AND** it throws `ExecTimeoutError` only when that poll holds no result

#### Scenario: The cadence slows for a long exec

- **GIVEN** an exec that still runs after 40 polls
- **WHEN** the exec waits for the next poll
- **THEN** it waits 10 s

#### Scenario: A refused submit fails the step

- **WHEN** `POST /exec` gets a status that is not `202`
- **THEN** the exec throws, and the `sandbox.exec` step fails

#### Scenario: A result with no provenance frame parses

- **WHEN** a terminal result holds no `provenance`
- **THEN** the exec returns the result with no throw, and the `provenance` is absent or has empty arms
