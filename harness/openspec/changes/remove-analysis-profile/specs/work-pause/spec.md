# Spec Delta

## ADDED Requirements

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

## MODIFIED Requirements

### Requirement: A host lists the active work, and resumes paused work

The runtime MUST give `CoreRuntime.work`, of the type `WorkSurface`, with `list(analysisId?)`, `stop(session, workId)`, `resume(session, workId)`, and `hold(session, workId)`. A work is a chat turn, a run, or a background call (see "A background call is a kind of work"). The profile of an index root belongs to no analysis, thus it is no work of this surface. `WorkKind` gives its kind, and `Work` is one item of the list.

With an analysis id, `list` MUST give each active work of that analysis. With no analysis id, `list` MUST give each active work of each analysis. Each item MUST carry the analysis id of its work. The count of the reads of one `list` MUST NOT depend on the count of analyses or of work.

`list` MUST give one item for each work id. Each item MUST hold each active waiting workflow of the work in `waiting`, with its waiter. For a work that runs and does not wait, `waiting` MUST be empty. A workflow is active when its DBOS status is `PENDING` or `ENQUEUED`. `list` MUST find the work as follows:

- A turn: the turn that holds a thread, only when the workflow of the turn is active. A claim of a thread can stay after its turn ends.
- A run: each run whose row is `running`. The run canceler also closes a row whose workflow ended.
- The work of each active waiting workflow that belongs to an analysis.

`list` MUST skip and delete a row of a pause whose workflow is no longer active.

`resume` MUST send one message to the topic of each waiting workflow of the work. The send MUST carry an idempotency key from the id of the pause. Thus a message never ends a later pause, and a second resume of the same pause sends nothing new. For a turn, `resume` MUST first put the credential of the session for the turn. Work of a different analysis than the session MUST give `not_found`.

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

### Requirement: A host stops active work

`CoreRuntime.work.stop(session, workId)` MUST end one work when it runs and when it waits in a pause. The stop MUST find the work in the `list` of the analysis of the session. A work that is not in that list MUST give `not_found`. Examples are a work of a different analysis, an unknown id, and a work that ended. A stop of a found work MUST give `stopped` with the item of the work.

#### Scenario: A stop of a paused turn through the surface

- **GIVEN** a turn that waits in `paused`
- **WHEN** a host calls `stop` with the turn id
- **THEN** the result is `stopped` with the item of the turn, the turn record is `aborted`, and the list of the analysis is empty

#### Scenario: A stop of work of a different analysis

- **GIVEN** a turn that waits in `paused`
- **WHEN** a host calls `stop` with the turn id and a session of a different analysis
- **THEN** the result is `not_found`, and the turn still waits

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

### Requirement: A pause is a durable wait in the body of its workflow

The workflow that meets a cause MUST wait inside its body with `DBOS.recv`, on a topic that holds the id of the pause. It MUST NOT cancel itself, and it MUST stay an active workflow. A recovery after a crash MUST return to the same wait from the checkpoints. A recovery MUST NOT resume the work.

Work inside a step MUST NOT pause, because a step cannot wait for a message. There the failure MUST leave as before.

#### Scenario: A paused run survives a restart

- **GIVEN** a run whose sandbox step waits in `paused`
- **WHEN** the host stops and starts again
- **THEN** the step waits in `paused` again, its row of the pause is unchanged, and no model request runs

#### Scenario: No workflow ends canceled for a pause

- **WHEN** a run pauses with the cause `host`
- **THEN** the status of its workflow is `PENDING`, and not `CANCELLED`

## REMOVED Requirements

### Requirement: A stop of paused work ends it
**Reason**: A scenario of the profile of an analysis goes.
**Migration**: See "A stop of a turn or of a run ends its paused work".

### Requirement: A stop uses the path of the kind of the work
**Reason**: A scenario of the profile of an analysis goes.
**Migration**: See "A stop of work uses the path of its kind".

### Requirement: Each work names its person
**Reason**: A scenario of the profile of an analysis goes.
**Migration**: See "Each work gives its person".
