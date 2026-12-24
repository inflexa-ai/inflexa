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

### Requirement: A resume renews the run credential first

When a host resumes work whose rows hold a run session, `WorkSurface.resume` SHALL call `RunAuthorizer.renew` one time for the work, with that run session and the `auth` of the session of the resume, before it sends a message. When the gate refuses, the resume SHALL give `{ kind: "refused", cause: "renewal_refused", reason }` with the reason of the host, SHALL send no message, and the work SHALL stay paused.

#### Scenario: A renewal opens the way

- **GIVEN** a paused run with a run session
- **WHEN** a host resumes it and the host renews the credential
- **THEN** the resume gives `resumed`, and the run sends its request again

#### Scenario: A refused renewal keeps the work paused

- **GIVEN** a paused run with a run session
- **WHEN** a host resumes it and the host refuses the renewal with the reason `r`
- **THEN** the resume gives `{ kind: "refused", cause: "renewal_refused", reason: "r" }`, the row stays, and the run sends nothing
