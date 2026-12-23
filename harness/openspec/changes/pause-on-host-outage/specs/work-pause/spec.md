## MODIFIED Requirements

### Requirement: A failure that a person or time can repair pauses the work

Durable work MUST pause, and it MUST NOT fail, for these causes and only for these:

- `outage`: a model request fails with a `provider` error with `retryable: true`, after the retries of the envelope. Or a service of the host does not answer: the request headers hook refuses with `transient: true`, or the host throws `HostOutage` at a build or at a tool call.
- `host`: a model request fails with a `suspend` error, or a gate inside a workflow gives an `err` with `suspend: true`. The cause carries the reason of the host.
- `credential`: a model request fails with an `auth` error, a chat turn has no credential before a model request, or the host refuses the credential of the work (`CredentialRefused`) at a build or at a tool call.
- `sign-in` with a target and an owner: the build of an agent with no person gives a need, because an attached MCP server needs a sign-in. The target is `{ kind: "mcp", url }`. The owner is `user`, `analysis`, or `org`: the level that the host named, else the level of the owner of the catalog. Only a host names `org`, for a credential that an admin of the organization signs in for each member. Thus the pause can tell the person that an admin must sign in.

`PauseCause` MUST be a discriminated union of the four kinds. The build of an agent MUST give `{ agent }` or `{ need }`, and one workflow helper (`buildPausing`) MUST pause on the need. `buildPausing` MUST take the pause and the abort signal of the work. A build that gives a need outside a workflow MUST fail. The build of a sub-agent MUST pause as each other build does.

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
- **THEN** the work pauses in `retrying` with the cause `outage`
- **AND** the timer builds the agent again, with no person

#### Scenario: An outage of the host at a tool call

- **GIVEN** a tool whose credential read throws `HostOutage`
- **WHEN** an agent calls the tool
- **THEN** the work pauses with the cause `outage`, and the model gets no error of the tool
- **AND** after the pause, the call has a result that says that it did not run, and the model decides to call again
- **AND** the calls that completed before do not run again

#### Scenario: The token of an MCP server meets an outage

- **GIVEN** an attached MCP server whose `token()` throws `HostOutage`
- **WHEN** a workflow builds its agent, or the agent calls a tool of the server
- **THEN** the work pauses with the cause `outage`, and the agent does not go on without the tools of the server

#### Scenario: An outage and a refused credential at one time

- **GIVEN** two turns, one that meets an outage of the host, and one whose credential the host refuses
- **WHEN** the two turns pause
- **THEN** the first waits in `retrying` with the cause `outage`, and it goes on with no person
- **AND** the second waits in `paused` with the cause `credential` until a person resumes it

#### Scenario: A restart during a pause of a tool call

- **GIVEN** work that waits because a tool call met `HostOutage` or `CredentialRefused`
- **WHEN** the host restarts
- **THEN** the recovered work waits again, and it does not fail

## ADDED Requirements

### Requirement: Work waits out an outage of the host where it can record no pause

Two kinds of places can record no pause: a replay of a build that passed before the restart, and the recorded steps that read the host before the work of a run starts. When the host throws `HostOutage` there, the work MUST wait and try again until the host answers. The wait MUST NOT write a pause, thus the list of the active work shows the work as active with no wait. A stop of the work MUST end the wait.

#### Scenario: The host restarts during an outage

- **GIVEN** a step that built its agent, and a host that restarts while its catalog service does not answer
- **WHEN** the recovered step builds its agent again
- **THEN** the step waits, and it goes on when the catalog answers

#### Scenario: A step starts during an outage

- **GIVEN** a host that throws `HostOutage` from the project view
- **WHEN** a run starts a step
- **THEN** the run does not fail, and the step starts when the host answers

#### Scenario: A stop ends the wait

- **GIVEN** a recovered workflow that waits out an outage
- **WHEN** a person stops the work
- **THEN** the wait ends with the cancellation, and the workflow builds no agent

### Requirement: The wait with no pause tries often, and then less often

Work that waits out an outage where it can record no pause MUST try each 5 s in the first minute. Then the delay MUST grow to at most 1 minute, with a random part.

#### Scenario: A long outage

- **GIVEN** a workflow that waits in place for more than 10 minutes
- **WHEN** it selects the delay of the next attempt
- **THEN** the delay is between 30 s and 1 minute, and two workflows select different delays

### Requirement: A stop closes a turn whose build waits

A person can stop a turn while the build of its agent waits, in a pause or in place. The harness MUST then end the turn, withdraw a message that the turn did not take, close the record of the turn, and release its thread.

#### Scenario: A stop during the pause of a build

- **GIVEN** a turn whose build waits in `retrying`
- **WHEN** a person stops the turn
- **THEN** the turn leaves the active work, and the next message of the thread starts a turn

#### Scenario: A stop of a recovered turn that waits in place

- **GIVEN** a turn that recovered during an outage of the host, and that waits to build its agent
- **WHEN** a person stops the turn
- **THEN** the record of the turn is `aborted`, and the next message of the thread starts a turn

### Requirement: An outage that work waits for writes one error record

When a workflow starts to wait for an outage, the harness MUST write one record at the error level with the code `work_outage`, the ids of the work, and the failure. The retries of the same wait MUST NOT write it again.

#### Scenario: An outage with two retries

- **GIVEN** a service of the host that fails three times and then answers
- **WHEN** a workflow waits for it
- **THEN** the log holds one error record with the code `work_outage`
