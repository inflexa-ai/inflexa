# work-pause Specification

## Purpose
Define how harness work pauses on a failure that a person or time can repair, how a host lists, resumes, holds, and stops that work, and how a pause keeps the run credential and the durable state of the work.

## Requirements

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

### Requirement: The loop sends the failed request again after a resume

When the loop runs in workflow code and a request series fails with a cause, the loop MUST pause. After the resume, it MUST run the series again with the requests that the series did not use. The steps that completed before the failure MUST stay in the conversation, and the loop MUST NOT run their tool calls again.

A live call that failed after its first output part leaves a partial reply. The loop MUST keep that reply as an interrupted reply. Then it MUST append one harness request that asks the model to continue its reply. A failed call with no partial reply MUST NOT change the conversation, thus the next request sends the same view.

Inside a workflow body, the loop MUST record the partial reply of a failed live call in a durable step before the pause. A replay of a failed model step gives no output parts. Thus a recovery MUST take the partial reply from that step, and it MUST keep the same interrupted reply and the same harness request. The display of the turn MUST also get the text of the recorded reply, in the order of the stream. A workflow that waited in a pause before the upgrade that added the step MUST replay its recorded operations.

The pause MUST apply to each request series of the loop: the series of the run, a follow-up request, and a request of a pass of the observation log.

#### Scenario: A resumed turn sends the same request

- **GIVEN** a turn whose second model request fails with a `suspend` error before its first output part
- **WHEN** the user resumes the turn
- **THEN** the turn sends a request whose messages equal the messages of the failed request
- **AND** the tool calls of the first round do not run again

#### Scenario: A partial reply continues

- **GIVEN** a live reply that fails with a retryable `provider` error after some text
- **WHEN** the timer of the pause sends the request again
- **THEN** the conversation holds the partial reply as an interrupted reply, and then one harness request to continue
- **AND** the stream of the turn keeps the partial text, and the new text comes after it

#### Scenario: A failed observer request pauses the turn

- **GIVEN** a turn whose observer request fails with a retryable `provider` error before its first output part
- **WHEN** the timer of the pause sends the request again and the observer replies
- **THEN** the pass appends its marker, and the turn continues

#### Scenario: A recovery during the pause keeps the partial reply

- **GIVEN** a live reply of a turn that fails with a retryable `provider` error after some text
- **AND** the host stops while the turn waits in the pause
- **WHEN** the turn recovers, and the timer of the pause sends the request again
- **THEN** the conversation holds the partial reply as an interrupted reply, and then one harness request to continue
- **AND** the stored turn holds the partial text before the new text

### Requirement: A gate refusal with the suspend flag pauses the work at the gate

When a gate inside a workflow gives an `err` with `suspend: true`, the work MUST pause with the cause `host` and the reason of the gate. After the resume, the work MUST call the gate again. These gates are inside a workflow:

- `RunCharge.open` of a run
- the label gate of a sandbox spawn, in the `start` method of the lease
- `ArtifactRegistry.resultsOf`, `ArtifactRegistry.versionsRead`, and `ArtifactRegistry.register` in a sandbox step

The `start` method of a lease waits under the work of the consumer of the lease, thus the resume of that work reaches it. After the resume, the method calls the gate again. The `acquire` of the consumer waits during the pause.

The gate `confirmAccess` of a sandbox command is inside a tool call. Its refusal ends the command, and the work pauses with the same cause. After the resume, the call has the result that it did not run, and the next command asks the gate again.

A gate that runs before the work starts MUST NOT pause. Its refusal stays a refusal.

#### Scenario: A refused spawn pauses the step

- **GIVEN** a `resolveSandboxLabels` hook that gives `err({ reason: "account_frozen", suspend: true })` and then `ok`
- **WHEN** a sandbox step acquires a lease, and the user resumes the run
- **THEN** the `start` method of the lease waits under the run before the first spawn makes a machine, and the `acquire` of the step waits
- **AND** the second spawn makes the sandbox, and the `acquire` of the step returns

#### Scenario: A refused question for the results pauses the step

- **GIVEN** a registry that gives `err({ reason: "r", suspend: true })` for `resultsOf` and then the results
- **WHEN** a sandbox step ends its agent, and the user resumes the run
- **THEN** the step waits, and it asks again after the resume and completes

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

### Requirement: Each waiting workflow writes a row and a part

Before it waits, a workflow MUST write one row of its pause in `cortex_paused_work`, in a step. The row MUST hold these values:

- the workflow id, as the key
- the work id and the work kind: the turn id and `turn`, the run id and `run`, or the id of the profile workflow and `profile`
- the waiter of the wait
- the analysis id, and the thread id of a turn
- the user id of the person of the work
- the state, the cause, the timer attempt, and the next retry
- the topic of the resume message, and the time of the pause

A sub-agent of a turn MUST write the turn id as its work id. A sandbox step and the synthesis of a run MUST write the run id. The `start` method of a lease MUST write the work id and the work kind of the consumer of the lease.

The user id of a turn and of a sub-agent of a turn MUST be the user of the session of the turn. The other pauses are the pauses of a run, a step, the synthesis, the `start` method of a lease, and a profile. Their user id MUST be the `identity.user` of the run session of the workflow. `PauseRecord` MUST give the user id as `userId`, typed `string | null`. A versioned migration MUST add the column, and a row that the migration finds MUST keep a null user id.

The workflow MUST also write a `data-pause` part to the stream of its work. The part MUST carry the workflow id, the waiter, the state, the cause, the timer attempt, the next retry, and the start of the wait. When the wait ends, the workflow MUST delete its row. Then it MUST write the part again with the state `running` and the end of the wait. The part MUST be a reconciling part, keyed by the workflow id.

The `start` method of a lease cannot write to the stream of the consumer. Thus the `acquire` wait of the consumer MUST read the row of the `start` method. Then it MUST write the part to the stream of the consumer.

#### Scenario: A paused sub-agent shows under its turn

- **GIVEN** a turn whose planner meets a `suspend` error
- **WHEN** the planner pauses
- **THEN** the row of the planner holds the turn id as its work id
- **AND** the stream of the turn holds a `data-pause` part of the planner

#### Scenario: A resume clears the row and the part

- **GIVEN** a step that waits in `paused`
- **WHEN** the user resumes the run
- **THEN** the row of the step is gone, and the latest `data-pause` part of the step has the state `running`

#### Scenario: The pause of a lease shows under its step

- **GIVEN** a sandbox step whose lease meets a refusal with the suspend flag at the label gate
- **WHEN** the `acquire` of the step reads the row of the `start` method
- **THEN** the row holds the run id as its work id and `run` as its work kind
- **AND** the stream of the step holds a `data-pause` part of the `start` method

#### Scenario: The row of a paused turn names the person of the turn

- **GIVEN** a turn that a session of `u1` opened
- **WHEN** the turn pauses on an outage
- **THEN** the row of the pause holds the user id `u1`

#### Scenario: The row of a paused step names the user of the run session

- **GIVEN** a run whose run session has the `identity.user` `u1`
- **WHEN** a step of the run pauses
- **THEN** the row of the pause holds the user id `u1`

### Requirement: Each wait names what waits

Each wait MUST name what waits with one waiter. The kinds of waiter are these:

- `turn`: the workflow of a chat turn.
- `sub-agent`, with the agent id: the child workflow of a sub-agent. The agent id is the name of the sub-agent, the same as the `agentId` of the source of its frames.
- `step`, with the step id: the child workflow of a sandbox step of a run.
- `synthesis`: the workflow of a run, while its synthesis waits.
- `run`: the workflow of a run, while it waits at its charge gate before its steps start.
- `profile`: the workflow of a data profile.

The `start` method of a lease MUST name the waiter of the consumer of the lease. A lease of a step names that step, and a lease of a data profile names `profile`.

The row of the pause, each `data-pause` part of the wait, and the item of the wait in `PausedWorkflow` MUST carry the waiter. A row that the harness wrote before it recorded the waiter has no waiter. The item of that wait, and a part that a mirror makes from that row, MUST then omit the waiter. The upgrade MUST NOT delete such a row.

#### Scenario: Two waiting steps of a run name their steps

- **GIVEN** a run whose steps `s1` and `s2` wait in `paused`
- **WHEN** a host lists the active work of the analysis
- **THEN** the item of the run holds two waiting workflows, with the waiters `{ kind: "step", stepId: "s1" }` and `{ kind: "step", stepId: "s2" }`
- **AND** the `data-pause` parts of the stream of the run give the same waiters

#### Scenario: A waiting sub-agent names its agent

- **GIVEN** a turn whose planner waits in `paused`
- **WHEN** a host lists the active work of the analysis
- **THEN** the waiting workflow of the planner has the waiter `sub-agent` with the agent id of the planner
- **AND** the `data-pause` part of the planner in the stream of the turn gives the same waiter

#### Scenario: The lease of a step names the step

- **GIVEN** a step `s1` whose lease meets a refusal with the suspend flag at the label gate
- **WHEN** the `acquire` of the step mirrors the pause
- **THEN** the row of the `start` method and its `data-pause` part hold the waiter `{ kind: "step", stepId: "s1" }`

#### Scenario: A run names the stage that waits

- **GIVEN** a run whose charge gate refuses with the suspend flag
- **WHEN** the run pauses
- **THEN** the row of the run holds the waiter `{ kind: "run" }`
- **AND** a later pause of the synthesis of the same run holds the waiter `{ kind: "synthesis" }`

#### Scenario: A row from before the upgrade has no waiter

- **GIVEN** a row of a pause with no waiter
- **WHEN** a host lists the active work of the analysis
- **THEN** the item of that wait has no waiter, and the row stays

### Requirement: The part of a wait keeps its start, its end, and its cause

Each `data-pause` part MUST carry `pausedAt`, the start of the wait in ISO 8601. A hold MUST keep the `pausedAt` of the wait.

The part that ends a wait has the state `running`. It MUST keep the cause, `pausedAt`, and the waiter of the wait. It MUST add `endedAt`, the time of the end in ISO 8601, and `end`. The value of `end` is one of these:

- `retry`: the deadline of a wait in `retrying` ended the wait.
- `resume`: a resume ended the wait.
- `abort`: a stop ended the wait.

The `endedAt` of a waiting workflow MUST come from a durable step. Thus a recovery writes the same time again. A wait whose clear step completed before the upgrade replays no time, and its end part then has no `endedAt`.

The wait of a consumer reads the pause of a lease from the row of the `start` method. That workflow waits only for the label gate with the cause `host`, thus in `paused`, and it has no stop signal. When the row is gone, the mirrored part MUST keep the cause, `pausedAt`, and the waiter of the last row that the wait read. Its `endedAt` MUST be the time when the wait saw the end, and its `end` MUST be `resume`. A wait that read no row MUST emit no end part.

#### Scenario: A resume ends a paused turn

- **GIVEN** a turn that waits in `paused` with the cause `host`
- **WHEN** the user resumes the turn
- **THEN** the last `data-pause` part of the turn has the state `running`, the cause `host`, the `pausedAt` of the wait, an `endedAt`, and `end: "resume"`

#### Scenario: A stop ends a paused turn

- **GIVEN** a turn that waits in `paused`
- **WHEN** the host stops the turn in the process that runs the turn
- **THEN** the last `data-pause` part of the turn has the state `running`, the cause, the `pausedAt` of the wait, an `endedAt`, and `end: "abort"`

#### Scenario: The timer ends a wait in retrying

- **GIVEN** a step that waits in `retrying` after an outage
- **WHEN** the deadline of the wait passes
- **THEN** the last `data-pause` part of the step has `end: "retry"`, and its `endedAt` is not before the next retry of the wait

#### Scenario: A hold keeps the start of the wait

- **GIVEN** a run that waits in `retrying` after an outage
- **WHEN** a person holds the run
- **THEN** the `data-pause` part in `paused` has the same `pausedAt` as the part in `retrying`

#### Scenario: The stream of a step shows the end of a lease pause

- **GIVEN** a step whose lease waits in `paused` at the label gate
- **WHEN** the user resumes the run
- **THEN** the stream of the step holds a `data-pause` part of the `start` method with the state `running` and `end: "resume"`
- **AND** that part keeps the cause and the `pausedAt` of the wait, and it has an `endedAt`

### Requirement: A host lists the active work, and resumes paused work

The runtime MUST give `CoreRuntime.work`, of the type `WorkSurface`, with `list(analysisId?)`, `stop(session, workId)`, `resume(session, workId)`, and `hold(session, workId)`. A work is a chat turn, a run, or a background call (see "A background call is a kind of work"). The profile of an index root belongs to no analysis, thus it is no work of this surface. `WorkKind` gives its kind, and `Work` is one item of the list.

With an analysis id, `list` MUST give each active work of that analysis. With no analysis id, `list` MUST give each active work of each analysis. Each item MUST carry the analysis id of its work. The count of the reads of one `list` MUST NOT depend on the count of analyses or of work.

`list` MUST give one item for each work id. Each item MUST hold each active waiting workflow of the work in `waiting`, with its waiter. For a work that runs and does not wait, `waiting` MUST be empty. A workflow is active when its DBOS status is `PENDING` or `ENQUEUED`. `list` MUST find the work as follows:

- A turn: the turn that holds a thread, only when the workflow of the turn is active. A claim of a thread can stay after its turn ends.
- A run: each run whose row is `running`. The run canceler also closes a row whose workflow ended.
- The work of each active waiting workflow that belongs to an analysis.

`list` MUST skip and delete a row of a pause whose workflow is no longer active.

`resume` MUST send one message to the topic of each waiting workflow of the work. The send MUST carry an idempotency key from the id of the pause. Thus a message never ends a later pause, and a second resume of the same pause sends nothing new. For a turn, `resume` MUST first put the credential of the session for the turn. Work of a different analysis than the session MUST give `not_found`.

`resume` MUST admit only the person who started the work: the `identity.user` of the session MUST equal the user id of each waiting workflow of the work. This applies to each kind of work, and to a sub-agent and a background call that wait under a turn. For another person, and for work with no recorded person, `resume` MUST give `{ kind: "refused", cause: "other_person", userId, reason }`. `userId` is the person who can resume the work, or `null` when the work has no recorded person. It MUST send no message, MUST NOT renew a run credential, and MUST NOT change the credential or the identity of the thread.

Each waiting workflow of a `Work` MUST carry `userId`, typed `string | null`: the user id of its row, which `resume` compares. It can differ from the `userId` of the `Work`, which is `null` for a wake turn and for a background call.

The resume of a run MUST read the waits of the run, compare the person of each one again, and write its messages in one transaction that holds the lock of the run row. When the row holds a terminal status, it MUST give `not_found` and send nothing. Thus a resume and a retry that ends the run (see the `run-retry` capability) come one after the other.

A resume in `retrying` MUST end the wait at once. Thus one call gives "retry now" and "resume".

#### Scenario: A resume ends each wait of a run

- **GIVEN** a run whose two sandbox steps wait in `paused`
- **WHEN** a host calls `resume` with the run id
- **THEN** the result is `resumed` with two workflows, and each step sends its request again

#### Scenario: A second resume does no harm

- **GIVEN** a step that waits in `paused`
- **WHEN** a host calls `resume` two times, and the step pauses again after the first resume
- **THEN** the second pause still waits

#### Scenario: A list does not show a row of an ended workflow

- **GIVEN** a row of a pause of a turn whose workflow an operator canceled
- **WHEN** a host lists the active work of the analysis
- **THEN** the list does not hold that turn, and the row is gone

#### Scenario: A run that runs is active work

- **GIVEN** a run whose row is `running`, and no waiting workflow of the run
- **WHEN** a host lists the active work of the analysis
- **THEN** the list holds the run with the kind `run` and an empty `waiting`

#### Scenario: A turn that ended is not active work

- **GIVEN** a turn whose workflow ended
- **WHEN** a host lists the active work of the analysis
- **THEN** the list does not hold that turn

#### Scenario: A list with no analysis id gives the work of each analysis

- **GIVEN** a turn of the analysis `a1` that waits in `paused`, and a run of the analysis `a2` whose step waits in `paused`
- **WHEN** a host calls `list` with no analysis id
- **THEN** the list holds the turn with the analysis id `a1` and the run with the analysis id `a2`, each with its waiting workflow

#### Scenario: A list with no analysis id and no work

- **GIVEN** no active work in any analysis
- **WHEN** a host calls `list` with no analysis id
- **THEN** the list is empty

#### Scenario: Another person cannot resume a turn

- **GIVEN** a paused turn that one person started, and a second person of the same analysis
- **WHEN** the second person resumes the turn
- **THEN** the result is `refused` with the cause `other_person` and the user id of the first person, the turn stays paused, and the thread keeps the credential of the first person
- **AND** a resume by the first person continues the turn under their credential

#### Scenario: Another person cannot resume a call of a turn

- **GIVEN** a turn whose sub-agent waits in `paused`, and a second person of the same analysis
- **WHEN** the second person resumes the work of the turn
- **THEN** the result is `refused`, and the sub-agent stays paused

#### Scenario: A refused resume of a run renews nothing

- **GIVEN** a paused run with a run session
- **WHEN** a person who did not launch the run resumes it
- **THEN** the result is `refused`, the harness does not call `RunAuthorizer.renew`, and it sends no message

#### Scenario: Work with no recorded person

- **GIVEN** a waiting workflow whose row holds no user id
- **WHEN** a person resumes its work
- **THEN** the result is `refused` with the cause `other_person` and the user id `null`, and the workflow still waits

#### Scenario: Each wait names the person who can resume it

- **GIVEN** a wake turn that waits in `paused` under the credential of `u1`, and whose claim names no person
- **WHEN** a host lists the active work
- **THEN** the `userId` of the work is `null`, and the `userId` of its wait is `u1`

#### Scenario: A resume after the retry of the run

- **GIVEN** a paused run of `u1`, and a retry of `u2` that ended it
- **WHEN** `u1` resumes the run
- **THEN** the result is `not_found`, and no workflow of the run gets a message

### Requirement: A person holds work that waits to retry

A wait in `retrying` MUST accept the message `{ kind: "hold" }` on the topic of its pause. On a hold, the wait MUST record its row as `paused` with no retry time, emit its part as `paused`, and wait for a resume with no timer. A wait in `paused` MUST ignore a hold. `CoreRuntime.work.hold` MUST send the hold to each wait of the work in `retrying`, with a key that names the pause, thus a second hold sends nothing new. It MUST give the count of those waits, and `not_found` for work of a different analysis than the session.

#### Scenario: A hold stops the timer of an outage

- **GIVEN** a run that waits in `retrying` after an outage
- **WHEN** a host holds the run
- **THEN** the row and the part of the wait read `paused`, the timer sends no request, and a resume sends the request again

### Requirement: A host stops active work

`CoreRuntime.work.stop(session, workId)` MUST end one work when it runs and when it waits in a pause. The stop MUST find the work in the `list` of the analysis of the session. A work that is not in that list MUST give `not_found`. Examples are a work of a different analysis, an unknown id, and a work that ended. A stop of a found work MUST give `stopped` with the item of the work. When the run canceler could not end the row of a run, the stop MUST reject, and it MUST NOT give `stopped`. The run is then still in the list, thus a second stop can end it.

#### Scenario: A stop of a paused turn through the surface

- **GIVEN** a turn that waits in `paused`
- **WHEN** a host calls `stop` with the turn id
- **THEN** the result is `stopped` with the item of the turn, the turn record is `aborted`, and the list of the analysis is empty

#### Scenario: A stop of work of a different analysis

- **GIVEN** a turn that waits in `paused`
- **WHEN** a host calls `stop` with the turn id and a session of a different analysis
- **THEN** the result is `not_found`, and the turn still waits

#### Scenario: A stop that does not end the run

- **GIVEN** a running run, and a database that refuses the end of its steps one time
- **WHEN** a host calls `stop` with the run id
- **THEN** the call rejects, and the run is still in the list of the analysis
- **AND** a second `stop` gives `stopped`, and the row of the run is `canceled`

### Requirement: A pause for a person suspends the run credential

The pause of a run, of a step of a run, of a sub-agent of a run, and of a profile SHALL record the run session of its workflow on its row. When the wait is in the state `paused`, or a person holds a wait in `retrying`, the pause SHALL call `RunAuthorizer.suspend` in a durable step, before it waits for the person. A wait in `retrying` SHALL NOT suspend, because its timer ends it with no person. A turn SHALL record no run session. A failed suspend SHALL NOT change the wait.

#### Scenario: A pause for a person suspends

- **GIVEN** a run with a run session that pauses with the cause `host`
- **WHEN** the pause writes its row
- **THEN** the row holds the run session, and `suspend` gets that session and the reason `paused:host`

#### Scenario: A held wait suspends

- **GIVEN** a run that waits in `retrying` after an outage
- **WHEN** a person holds the work
- **THEN** the row keeps the run session, and `suspend` gets the reason `paused:outage`

#### Scenario: A wait on the timer does not suspend

- **WHEN** an outage pauses a run in `retrying`, and the timer ends the wait
- **THEN** `suspend` is not called

### Requirement: A resume renews the run credential first

When a host resumes work whose rows hold a run session, `WorkSurface.resume` SHALL call `RunAuthorizer.renew` one time for the work, with that run session and the `auth` of the session of the resume, before it sends a message. When the gate refuses, the resume SHALL give `{ kind: "refused", cause: "renewal_refused", reason }` with the reason of the host, SHALL send no message, and the work SHALL stay paused.

A stop or a retry can cancel the run during the renewal. The resume SHALL then revoke the authorization of the run under the session of the resume with `RunAuthorizer.revokeByMandateId`, and give `not_found`. For a different terminal status, it SHALL give `not_found` and revoke nothing, because the body of the run revokes its authorization at its end. When the resume refuses after the renewal because a wait belongs to another person, it SHALL suspend the run credential again with `RunAuthorizer.suspend`, because the work stays paused.

#### Scenario: A renewal opens the way

- **GIVEN** a paused run with a run session
- **WHEN** a host resumes it and the host renews the credential
- **THEN** the resume gives `resumed`, and the run sends its request again

#### Scenario: A refused renewal keeps the work paused

- **GIVEN** a paused run with a run session
- **WHEN** a host resumes it and the host refuses the renewal with the reason `r`
- **THEN** the resume gives `{ kind: "refused", cause: "renewal_refused", reason: "r" }`, the row stays, and the run sends nothing

#### Scenario: A retry wins during the renewal

- **GIVEN** a paused run, and a host that renews its credential for a resume
- **WHEN** a retry ends the run before the resume takes the lock of the run
- **THEN** the resume gives `not_found`, and the authorization of the run is revoked

#### Scenario: A step of another person pauses during the renewal

- **GIVEN** a paused run, and a host that renews its credential for a resume
- **WHEN** a wait of another person is in the work after the renewal
- **THEN** the resume gives `refused` with the cause `other_person`, and the run credential is suspended again

### Requirement: A pause is a durable wait in the body of its workflow

The workflow that meets a cause MUST wait inside its body with `DBOS.recv`, on a topic that holds the id of the pause. It MUST NOT cancel itself, and it MUST stay an active workflow. A recovery after a crash MUST return to the same wait from the checkpoints. A recovery MUST NOT resume the work.

A pause for a person suspends the run credential, thus the host refuses that credential to each workflow of the run until the resume. A recovery builds the agent of a workflow again. When the build passed before the recovery, and the host refuses the credential now, the workflow MUST NOT fail while a pause of its work holds the credential suspended. It MUST wait until a resume renewed the credential, or until that pause ended. Then it MUST build its agent again and continue from its checkpoints. A cancel of the waiting workflow MUST end its wait, and the workflow MUST NOT build its agent again. This wait MUST NOT record an operation of the workflow. It applies to the workflow that paused, and to each other workflow of the run that builds an agent.

A refusal while no pause of the work holds the credential suspended MUST fail the build as before.

Work inside a step MUST NOT pause, because a step cannot wait for a message. There the failure MUST leave as before.

#### Scenario: A paused run survives a restart

- **GIVEN** a run whose sandbox step waits in `paused`
- **WHEN** the host stops and starts again
- **THEN** the step waits in `paused` again, its row of the pause is unchanged, and no model request runs

#### Scenario: No workflow ends canceled for a pause

- **WHEN** a run pauses with the cause `host`
- **THEN** the status of its workflow is `PENDING`, and not `CANCELLED`

#### Scenario: The host refuses the suspended credential after a restart

- **GIVEN** a run whose step `S1` waits in `paused` and whose step `S2` waits for the model, and a host that refuses the suspended credential
- **WHEN** the host stops and starts again
- **THEN** no step fails, the row of the pause is unchanged, and `S1` sends no model request
- **AND** a resume renews the credential, and the run completes with both steps

#### Scenario: A refusal with no suspended credential fails the build

- **GIVEN** a workflow whose build passed before a recovery, and no pause of its work
- **WHEN** the host refuses the credential at the build of the recovery
- **THEN** the workflow fails with the refusal

#### Scenario: A cancel ends the wait of a recovery

- **GIVEN** a recovered workflow that waits for the renewal of the suspended credential
- **WHEN** a cancel reaches the workflow, alone or with its run
- **THEN** the wait ends with no more build, and the status of the workflow is `CANCELLED`

### Requirement: One read gives the active work of a list of analyses

`WorkSurface` MUST give `listByAnalyses({ analysisIds, userId?, limit })`. The read MUST give the active work of the listed analyses, with each waiting workflow of each work. The rules of `list` MUST apply: the same sources, the same active test of a workflow, one item for each work id, and the delete of the rows of ended pauses. 

A user id MUST narrow the result to the work whose `userId` equals it. A work with a null `userId` MUST NOT match a user id. The read MUST give at most `limit` items. The limit MUST be clamped to the range 1 to 200, the bounds of `listRecentThreads`. An empty list of analysis ids MUST give an empty result and send no query.

The items MUST come in this order:

1. Each work that waits, the oldest pause first, with the work id as the tie break.
2. Each run that does not wait, the newest start first, with the run id as the tie break.
3. Each turn that does not wait, by work id.

The read MUST send one SQL statement over the app tables, whatever the length of the list. It MUST then read the status of the listed workflows from DBOS one time. A work whose workflow ended MUST NOT be in the result, thus a result can hold fewer than `limit` items. The statement applies the limit before the status read. Thus a row of an ended pause can also change which work fills the limit, until the read deletes the row. The items of a result MUST obey the order above with the waits that the status read confirms.

The `list` of `WorkSurface` MUST keep its behavior.

#### Scenario: The paused work of one person across analyses

- **GIVEN** a turn of `u1` in analysis `a1` that waits in `paused`, and a run of `u2` in `a1`
- **AND** a turn of `u1` in analysis `a2` that waits in `paused`
- **WHEN** a host calls `listByAnalyses` with `[a1, a2]`, the user id `u1`, and a limit of 10
- **THEN** it gives the two turns, each with its waiting workflow, and not the run

#### Scenario: An analysis outside the list

- **GIVEN** a run of `u1` in analysis `a3`
- **WHEN** a host calls `listByAnalyses` with `[a1]` and the user id `u1`
- **THEN** the result does not hold the run

#### Scenario: The limit bounds the result

- **GIVEN** three runs of `u1` that run with no pause
- **WHEN** a host calls `listByAnalyses` with a limit of 2
- **THEN** it gives the two runs with the newest start

#### Scenario: A row of an ended pause goes away

- **GIVEN** a row of a pause of a turn whose workflow an operator canceled
- **WHEN** a host calls `listByAnalyses` for its analysis
- **THEN** the result does not hold that turn, and the row is gone

#### Scenario: A row of an ended pause does not move a run up

- **GIVEN** an older run with a row of an ended pause, and a newer run, both `running`, with no active wait
- **WHEN** a host calls `listByAnalyses` for their analysis with a limit of 2
- **THEN** it gives the newer run first, then the older run, each with an empty `waiting`
- **AND** the row of the ended pause is gone

#### Scenario: One statement serves the list

- **WHEN** a host calls `listByAnalyses` for a list of 20 analyses
- **THEN** it sends one app query and one DBOS status read

### Requirement: A background call is a kind of work

`WorkKind` MUST have the member `call`. `list` MUST give one item for each `running` background call of the analysis, with its tool, its turn, its start time, its state, its short id, and its deadline when one exists: the same fields as the background descriptor of the thread stream. A promoted sub-agent that waits in a pause MUST list as a `call`. A stop of that work MUST stop the call and not the turn. The list MUST also give, for each thread, whether an item waits for a person.

#### Scenario: A promoted call lists as work

- **GIVEN** a promoted call
- **WHEN** the host lists the work of the analysis
- **THEN** the list holds the call with its tool, its turn, its state, and its short id

#### Scenario: A stop of the call keeps the turn

- **GIVEN** a promoted call and its turn
- **WHEN** the host stops the work of the call
- **THEN** the call row is `canceled`, and the turn runs on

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

### Requirement: A stop of a turn or of a run ends its paused work

The stop of a turn and the cancel of a run MUST end paused work, and they MUST delete the rows of the work. The stop of a turn in the process that runs the turn MUST end the wait through the abort of the turn. The turn then closes as `aborted`.

#### Scenario: A stop of a paused turn

- **GIVEN** a turn that waits in `paused`
- **WHEN** the host stops the turn
- **THEN** the turn record is `aborted`, the thread is free for a new turn, and the row of the pause is gone

#### Scenario: A cancel of a paused run

- **GIVEN** a run whose step waits in `paused`
- **WHEN** the run canceler cancels the run
- **THEN** the run row is `canceled`, and no row of a pause of the run is left

### Requirement: A stop of work uses the path of its kind

The stop MUST use the path of the kind of the work:

- A turn: `chatTurns.stop` of the runtime.
- A run: a run canceler that the runtime makes with `createRunCanceler`, with the run charge, the run authorizer, and the provenance hook of the runtime.
- A background call: the stop of the call (see the `background-calls` capability).

#### Scenario: A stop of a paused run through the surface

- **GIVEN** a run whose step waits in `paused`
- **WHEN** a host calls `stop` with the run id
- **THEN** the result is `stopped` with the item of the run, the run row is `canceled`, and the list of the analysis is empty

#### Scenario: A stop of a background call through the surface

- **GIVEN** a running background call
- **WHEN** a host calls `stop` with the id of the call
- **THEN** the result is `stopped` with the item of the call, the row of the call is `canceled`, and the inbox holds one `call.canceled` item

### Requirement: Each work gives its person

`Work` MUST give `userId`, typed `string | null`, the person of the work. The value MUST come from the source row of the work:

- a turn: the user of the active turn on the claim of its thread
- a run: the user id of the run row

A work that only its pause rows name MUST take the user id of its rows. A source row with no user id MUST give `null`. Each read of the work surface MUST fill the value, `list` included.

#### Scenario: A running turn names its person

- **GIVEN** a turn that a session of `u1` opened, and that runs with no pause
- **WHEN** a host lists the active work of the analysis
- **THEN** the turn has `userId` `u1`

### Requirement: Work that starts under a suspended credential waits for the resume

A run can start new work while a pause holds its credential suspended: a step whose dependencies ended, and a turn of the run agent. When the host refuses the credential at the first read of the project view of that work, the work MUST wait until the resume, or until that pause ended. Then it MUST read the view again and go on. The wait MUST NOT write a pause of its own, thus one resume of the run ends it.

#### Scenario: A step starts while a different step waits for a person

- **GIVEN** a run whose step `S1` waits in `paused`, and whose step `S3` depends on `S2`
- **AND** a host that refuses the project view under the suspended credential
- **WHEN** `S2` ends
- **THEN** the run and `S1` do not fail, and the run has one pause
- **AND** a resume of the run completes `S1`, `S2`, and `S3`

#### Scenario: An event wakes the run agent during a pause

- **GIVEN** a run whose step waits in `paused`, and a host that refuses the project view under the suspended credential
- **WHEN** an event of the run starts a turn of the run agent
- **THEN** the turn waits, and the run does not fail
- **AND** the turn goes on after the resume

### Requirement: A failed first read with no suspended credential fails the work

A refusal of the credential while no pause of the run holds it suspended MUST fail the work. A failure of the project view that is not a refused credential MUST fail the work with no wait.

#### Scenario: A refused view with no pause fails the work

- **GIVEN** a run with no pause, and a host that refuses its credential
- **WHEN** a step of the run reads the project view
- **THEN** the step fails

### Requirement: Work waits out an outage of the host where it can record no pause

Two kinds of places can record no pause: a replay of a build that passed before the restart, and the recorded steps that read the host before the work of a run starts. When the host throws `HostOutage` there, the work MUST wait and try again until the host answers. The wait MUST record no operation in the workflow. A stop of the work MUST end the wait.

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

### Requirement: A run that starts to wait for a person leaves a record

When a workflow of a run writes its row in the state `paused`, and no other workflow of the run holds the run credential suspended, the same transaction MUST write one record of the pause. Another workflow holds the credential suspended by the rule of the wait for the renewal: it is live, it waits in `paused`, and no resume reached it.

#### Scenario: A run that pauses leaves a record

- **GIVEN** a run with no paused workflow
- **WHEN** a step of the run writes its row in the state `paused`
- **THEN** the run has one record of a pause

### Requirement: The record of a pause holds the kind of the cause and stays

The record MUST hold the run id, the analysis id, the kind of the cause, and the time of the write. It MUST NOT hold the URL of a server or the reason of a host. It MUST stay when the wait ends.

#### Scenario: The record of a sign-in names no server

- **GIVEN** a run that pauses with the cause `sign-in` for the URL of an MCP server
- **WHEN** a reader reads the record
- **THEN** the record has `sign-in` and not the URL

#### Scenario: The record stays after the resume

- **GIVEN** a run that waits in `paused`
- **WHEN** a host resumes the run
- **THEN** the row of the pause is gone, and the record stays

### Requirement: One pause of a run leaves one record

Workflows of one run that pause at the same time MUST leave one record. A step of the pause that runs again after a crash MUST leave no second record.

#### Scenario: Two steps that pause together leave one record

- **GIVEN** a run whose steps `s1` and `s2` run
- **WHEN** the two steps pause at the same time with the cause `host`
- **THEN** the run has one record of a pause, with the cause `host`

#### Scenario: A pause after a resume leaves a new record

- **GIVEN** a run whose steps `s1` and `s2` wait in `paused`, and a resume that reached the two steps
- **WHEN** `s1` pauses again before `s2` removed its row
- **THEN** the run has two records

#### Scenario: A step of the pause that runs again

- **GIVEN** a pause that wrote its row and its record
- **WHEN** the same write runs again
- **THEN** the run has one record

### Requirement: Only a wait for a person leaves a record

A wait in `retrying`, a pause of a turn, a pause of a profile, and a pause with no run credential MUST leave no record. A hold moves a wait of a run from `retrying` to `paused`, thus it MUST leave a record by the same rules, at the time of the hold.

#### Scenario: The timer of an outage leaves no record

- **WHEN** a step of a run waits in `retrying`, and the timer ends the wait
- **THEN** the run has no record of a pause

#### Scenario: A pause with no run credential leaves no record

- **GIVEN** two workflows of a run that hold no run session
- **WHEN** the two pause
- **THEN** the run has no record of a pause

#### Scenario: A hold leaves a record

- **GIVEN** a run with a run credential whose one step waits in `retrying`
- **WHEN** a person holds the run
- **THEN** the run has one record, with the time of the hold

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

### Requirement: A person controls a long wait in place

A resume of work that shows as `retrying` in place MUST start the next attempt at once. A hold MUST stop the attempts and show the work as `paused`, until a resume or a stop. Work that a person holds MUST NOT read the service of the host, also after a restart, and also when the database does not answer for a time. A stop MUST remove the row, and the wait MUST NOT write it again.

#### Scenario: Try now

- **GIVEN** a step that shows as `retrying` in place
- **WHEN** a person resumes the work
- **THEN** the next attempt starts within a few seconds

#### Scenario: Hold

- **GIVEN** a step that shows as `retrying` in place
- **WHEN** a person holds the work, and the host answers
- **THEN** the step makes no attempt and shows as `paused`, and a resume starts the attempt

#### Scenario: A restart during a hold

- **GIVEN** a step that a person held in place
- **WHEN** the host restarts, and its service answers
- **THEN** the step still shows as `paused`, and it reads the service only after a resume

#### Scenario: A hold with no process

- **GIVEN** a step that shows as `retrying` in place, and a host that stopped
- **WHEN** a person holds the work, and the host starts again
- **THEN** the step shows as `paused` and makes no attempt

#### Scenario: The database fails for a time

- **GIVEN** a step that a person held in place
- **WHEN** the host restarts, and the first read of the row fails
- **THEN** the step makes no attempt, and it stays `paused` until a resume

#### Scenario: A stop during a hold

- **GIVEN** a turn that a person held in place
- **WHEN** a person stops the turn
- **THEN** the turn builds no agent, and no row of the turn stays

#### Scenario: Two steps wait in one run

- **GIVEN** a run whose dispatch of two steps waits in place
- **WHEN** a person resumes the run
- **THEN** each of the two starts its next attempt

#### Scenario: A stop of a long wait

- **GIVEN** a step that shows as `retrying` in place
- **WHEN** a person stops the work
- **THEN** the wait ends, and no row of the work stays
