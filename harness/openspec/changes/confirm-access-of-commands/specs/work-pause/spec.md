## MODIFIED Requirements

### Requirement: A failure that a person or time can repair pauses the work

Durable work MUST pause, and it MUST NOT fail, for these causes and only for these:

- `outage`: a model request fails with a `provider` error with `retryable: true`, after the retries of the envelope. Or a service of the host does not answer: the request headers hook refuses with `transient: true`, or the host throws `HostOutage` at a build or at a tool call.
- `host`: a model request fails with a `suspend` error, or a gate inside a workflow gives an `err` with `suspend: true`, the gate of a sandbox command too. The cause carries the reason of the host.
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

#### Scenario: A file read meets an outage

- **GIVEN** a file store of the host whose read fails, with `HostOutage` as the cause
- **WHEN** an agent calls `read_file`
- **THEN** the work pauses with the cause `outage`, and the model gets no error of the tool

### Requirement: A gate refusal with the suspend flag pauses the work at the gate

When a gate inside a workflow gives an `err` with `suspend: true`, the work MUST pause with the cause `host` and the reason of the gate. After the resume, the work MUST call the gate again. These gates are inside a workflow:

- `RunCharge.open` of a run
- the label gate of a sandbox spawn, in the `start` method of the lease
- `ArtifactRegistry.register` in a sandbox step

The `start` method of a lease waits under the work of the consumer of the lease, thus the resume of that work reaches it. After the resume, the method calls the gate again. The `acquire` of the consumer waits during the pause.

The gate `confirmAccess` of a sandbox command is inside a tool call. Its refusal ends the command, and the work pauses with the same cause. After the resume, the call has the result that it did not run, and the next command asks the gate again.

A gate that runs before the work starts MUST NOT pause. Its refusal stays a refusal.

#### Scenario: A refused spawn pauses the step

- **GIVEN** a `resolveSandboxLabels` hook that gives `err({ reason: "account_frozen", suspend: true })` and then `ok`
- **WHEN** a sandbox step acquires a lease, and the user resumes the run
- **THEN** the `start` method of the lease waits under the run before the first spawn makes a machine, and the `acquire` of the step waits
- **AND** the second spawn makes the sandbox, and the `acquire` of the step returns
