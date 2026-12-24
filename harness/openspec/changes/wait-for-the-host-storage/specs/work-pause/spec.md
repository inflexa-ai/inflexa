## MODIFIED Requirements

### Requirement: A failure that a person or time can repair pauses the work

Durable work MUST pause, and it MUST NOT fail, for these causes and only for these:

- `outage`: a model request fails with a `provider` error with `retryable: true`, after the retries of the envelope. Only the model provider gives this cause.
- `host`: a model request fails with a `suspend` error, or a gate inside a workflow gives an `err` with `suspend: true`, the gate of a sandbox command too. The cause carries the reason of the host. Or a service of the host does not answer: the request headers hook, or the gate `resolveSandboxLabels`, `resolveReadVolume`, or `ArtifactRegistry.register`, refuses with `transient: true`, or the host throws `HostOutage` at a build or at a tool call. The cause then carries the code of the outage (see the host-hooks spec), and never the text of the host, because that text can name an address.
- `credential`: a model request fails with an `auth` error, a chat turn has no credential before a model request, or the host refuses the credential of the work (`CredentialRefused`) at a build, at a tool call, or at the gate of a sandbox command.
- `sign-in` with a target and an owner: the build of an agent with no person gives a need, because an attached MCP server needs a sign-in. The target is `{ kind: "mcp", url }`. The owner is `user`, `analysis`, or `org`: the level that the host named, else the level of the owner of the catalog. Only a host names `org`, for a credential that an admin of the organization signs in for each member. Thus the pause can tell the person that an admin must sign in.

`PauseCause` MUST be a discriminated union of the four kinds. The build of an agent MUST give `{ agent }` or `{ need }`, and one workflow helper (`buildPausing`) MUST pause on the need. `buildPausing` MUST take the pause and the abort signal of the work. A build that gives a need outside a workflow MUST fail. The build of a sub-agent MUST pause as each other build does.

`HostOutage` and `CredentialRefused` count also as a cause of the thrown error, at each depth that the classification of a provider error reads. For example, a file read of the host fails with an error that has `HostOutage` as its cause.

A pause that starts at a tool call MUST survive a restart of the host: the recovered work MUST return to the same wait.

Durable work is a chat turn, a sub-agent of a turn, a run with its steps and its synthesis, and the data profile. Each other failure MUST fail the work as before. The harness MUST select a cause from the kind of the error, from its name, or from a flag of the gate. It MUST NOT select a cause from the text of an error message, and it MUST NOT read the reason of the host.

#### Scenario: A suspend error pauses a sandbox step

- **GIVEN** a provider whose `suspendOn` map is `{ 402: "payment_required" }`
- **WHEN** a model request of a sandbox step fails with the status `402`
- **THEN** the step pauses with the cause `{ kind: "host", reason: "payment_required" }`, and the step does not fail

#### Scenario: A refused request does not pause

- **GIVEN** a model request of a chat turn that fails with a `provider` error with the status `400`
- **WHEN** the turn gets the failure
- **THEN** the turn fails as before, and no pause starts

#### Scenario: The text of an error message does not start a pause

- **GIVEN** a model request that fails with the status `400` and a response body with the text `budget exceeded`
- **WHEN** the harness examines the failure
- **THEN** no pause starts

#### Scenario: A credential of the organization pauses with the owner org

- **GIVEN** a host whose MCP `AuthProvider` throws `SignInRequired` with the owner `org`
- **WHEN** the build of a step finds the server
- **THEN** the step pauses with the cause `sign-in` and the owner `org`

#### Scenario: An MCP server that needs a sign-in pauses a step

- **GIVEN** a step whose executor attaches the HTTP server `lims`, and the host has no token for `lims`
- **WHEN** the step builds its agent
- **THEN** the step pauses with the cause `{ kind: "sign-in", target: { kind: "mcp", url: <the URL of lims> }, owner: "analysis" }`

#### Scenario: An outage of the host at the build of an agent

- **GIVEN** a catalog of the host that throws `HostOutage`
- **WHEN** a workflow builds its agent
- **THEN** the work pauses in `retrying` with the cause `{ kind: "host", reason: "service_unavailable" }`
- **AND** the timer builds the agent again, with no person

#### Scenario: An outage of the host at a tool call

- **GIVEN** a tool whose credential read throws `HostOutage`
- **WHEN** an agent calls the tool
- **THEN** the work pauses in `retrying` with the cause `host`, and the model gets no error of the tool
- **AND** after the pause, the call has a result that says that it did not run, and the model decides to call again
- **AND** the calls that completed before do not run again

#### Scenario: The token of an MCP server meets an outage

- **GIVEN** an attached MCP server whose `token()` throws `HostOutage`
- **WHEN** a workflow builds its agent, or the agent calls a tool of the server
- **THEN** the work pauses in `retrying` with the cause `host`, and the agent does not go on without the tools of the server

#### Scenario: An outage and a refused credential at one time

- **GIVEN** two turns, one that meets an outage of the host, and one whose credential the host refuses
- **WHEN** the two turns pause
- **THEN** the first waits in `retrying` with the cause `host`, and it goes on with no person
- **AND** the second waits in `paused` with the cause `credential` until a person resumes it

#### Scenario: A restart during a pause of a tool call

- **GIVEN** work that waits because a tool call met `HostOutage` or `CredentialRefused`
- **WHEN** the host restarts
- **THEN** the recovered work waits again, and it does not fail

#### Scenario: A file read meets an outage

- **GIVEN** a file store of the host whose read fails, with `HostOutage` as the cause
- **WHEN** an agent calls `read_file`
- **THEN** the work pauses in `retrying` with the cause `host`, and the model gets no error of the tool

#### Scenario: An outage of the host keeps its code after a restart

- **GIVEN** a tool call that met `HostOutage` with the code `storage_unavailable`, and work that waits for it
- **WHEN** the host restarts
- **THEN** the work waits again with the cause `{ kind: "host", reason: "storage_unavailable" }`

### Requirement: An outage retries on a timer with no end

A pause MUST be in one of two states. In `retrying`, the system sends the request again at a deadline. In `paused`, only a resume ends the wait.

A pause for an outage of the model provider or of the host MUST start in `retrying`. The deadline MUST come from `DBOS.now()`, thus a recovery keeps it. The delays of the default schedule are 1, 5, 15, and 30 minutes. After the last delay, the pause MUST stay in `retrying` and use the last delay again, with no end. A person can hold the pause. A host MUST be able to give its own schedule. An empty schedule sends an outage to `paused` at once.

A pause for a refusal of the host, with the cause `host` too, and a pause with the cause `credential` or `sign-in` MUST start in `paused`. Thus the state, and not the cause, says if the work goes on with no person. The server MUST NOT end a wait in `paused` by itself.

#### Scenario: An outage keeps the last delay after the schedule

- **GIVEN** a schedule of two delays, and a provider that fails each request with a `503`
- **WHEN** a turn makes a model request
- **THEN** the turn waits in `retrying` with the attempt 1, then with the attempt 2, and then in `retrying` with the second delay again

#### Scenario: A recovery keeps the deadline

- **GIVEN** a step in `retrying` whose deadline is 5 minutes after its pause
- **WHEN** the host restarts 2 minutes after the pause
- **THEN** the step sends the request again 5 minutes after the pause, not 5 minutes after the restart

### Requirement: A long wait in place shows as `retrying`

Work that waits in place for about 1 minute MUST show in the list of the active work as `retrying`, with the cause `host`, the code of the outage, and the time of the next attempt. A shorter wait MUST show nothing. When the host answers, the work MUST show as active with no wait, also when the process that waited is gone. The wait MUST NOT change the row of a recorded pause of the same workflow. The row of the wait MUST hold no run session, thus the run credential does not read as suspended.

#### Scenario: A long outage

- **GIVEN** a recovered step that waits in place
- **WHEN** the outage lasts longer than 1 minute
- **THEN** the list gives the step as `retrying` with the cause `host` and `retryAt`, and as active with no wait after the host answers

#### Scenario: A short outage

- **WHEN** the host answers before 1 minute ends
- **THEN** no row was written

#### Scenario: The host restarts during the wait

- **GIVEN** a step that shows as `retrying` because it waits in place
- **WHEN** the host restarts, and its service answers before the first attempt of the recovered step
- **THEN** the step shows as active with no wait, and the run completes

#### Scenario: A step in a pause recovers during an outage

- **GIVEN** a step that waits in `paused` for a person
- **WHEN** the host restarts, and the recovered step waits in place for longer than 1 minute
- **THEN** the row stays the row of the pause, and a resume completes the run
