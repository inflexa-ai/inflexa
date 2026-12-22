# Spec Delta

## MODIFIED Requirements

### Requirement: A gate refusal with the suspend flag pauses the work at the gate

When a gate inside a workflow gives an `err` with `suspend: true`, the work MUST pause with the cause `host` and the reason of the gate. After the resume, the work MUST call the gate again. These gates are inside a workflow:

- `RunCharge.open` of a run
- the label gate of a sandbox spawn, in the `start` method of the lease
- `ArtifactRegistry.register` in a sandbox step

The `start` method of a lease waits under the work of the consumer of the lease, thus the resume of that work reaches it. After the resume, the method calls the gate again. The `acquire` of the consumer waits during the pause.

A gate that runs before the work starts MUST NOT pause. Its refusal stays a refusal.

#### Scenario: A refused spawn pauses the step

- **GIVEN** a `resolveSandboxLabels` hook that gives `err({ reason: "account_frozen", suspend: true })` and then `ok`
- **WHEN** a sandbox step acquires a lease, and the user resumes the run
- **THEN** the `start` method of the lease waits under the run before the first spawn makes a machine, and the `acquire` of the step waits
- **AND** the second spawn makes the sandbox, and the `acquire` of the step returns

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
