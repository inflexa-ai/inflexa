## ADDED Requirements

### Requirement: A retry attempt has one run

A direct retry MUST require an `attemptId` UUID. At the launch boundary, the Harness MUST durably bind it to one run. A matching replay MUST recover that run after launch, including after the run ends. Dispatch recovery MUST use the same reservation and MUST NOT start another workflow for the attempt.

#### Scenario: An accepted response is lost

- **GIVEN** a retry attempt launched a run and the caller lost the response
- **WHEN** the caller repeats the request after that run reaches a terminal state
- **THEN** the result gives the original `runId`, `retriedFromRunId`, and `planId`
- **AND** the attempt produces one run and one billable launch

#### Scenario: Concurrent requests use the same reservation

- **WHEN** requests for the same attempt overlap
- **THEN** the requests use one run reservation
- **AND** a request while the first dispatch is in progress returns `retry_attempt_pending`
- **AND** a matching replay after acceptance returns that run

#### Scenario: Dispatch is interrupted after reservation

- **GIVEN** a retry attempt reserved a run and its host stopped before the workflow started
- **WHEN** the caller repeats the request inside the repair grace
- **THEN** it gets `retry_attempt_pending`
- **WHEN** the caller repeats the request after the repair grace
- **THEN** the repeated request starts the workflow of the reserved run
- **AND** if the workflow had already started before the host stopped, each replay returns that run without another launch

#### Scenario: A replay follows an authorization refusal

- **GIVEN** the authorization of a reserved attempt was refused, and its run failed
- **WHEN** the caller repeats the request
- **THEN** the Harness authorizes the current request again and starts the reserved run, or gives the new refusal
- **AND** the attempt still has one run

#### Scenario: The start of a retry is ambiguous

- **GIVEN** the launcher of a reserved attempt failed, and the workflow can exist
- **THEN** the request gets `retry_attempt_pending`, and the run and its mandate stay
- **WHEN** the caller repeats the request after the repair grace and no workflow exists
- **THEN** the repeated request starts the workflow of the reserved run

#### Scenario: A late dispatcher cannot fail a reopened run

- **GIVEN** a replay reopened a reserved run after the repair grace
- **WHEN** the first dispatcher of the attempt gets an authorization refusal later
- **THEN** the run stays `running`

#### Scenario: A replay follows the archive of a thread

- **GIVEN** a retry attempt reserved a run for a thread, and the thread is archived
- **WHEN** the caller repeats the request
- **THEN** a started run is returned, and a reserved run starts with its saved thread

#### Scenario: A saved thread ID names a thread of another user

- **GIVEN** a reserved run saved a thread, and the thread ID now names a thread of another user or analysis
- **WHEN** a replay reopens the run
- **THEN** the run starts with no thread, and the thread gets no subscription

#### Scenario: A replay writes nothing

- **GIVEN** the run of a retry attempt started
- **WHEN** the caller repeats the request
- **THEN** the replay returns the run, and it moves no file index

#### Scenario: A person intentionally starts a new retry

- **GIVEN** the accepted run of a retry attempt ended
- **WHEN** a caller uses a new attempt ID to retry an eligible source run
- **THEN** the existing launch rules apply and can start a new run

### Requirement: An attempt binds to the original caller scope and request

The Harness MUST compare the caller's user, organization, analysis, project, source run, and optional requested thread with the saved attempt before it uses the reservation. A mismatch MUST return `retry_attempt_conflict` with no run information. The host MUST check current execute access before each retry request.

#### Scenario: An attempt ID is replayed with different inputs

- **GIVEN** a retry request reserved a run
- **WHEN** a request repeats the ID with a different caller scope or changes the requested thread
- **THEN** it gets a conflict
- **AND** it gets no private run result and starts no work

## MODIFIED Requirements

### Requirement: `CoreRuntime.retryRun` launches a linked run under caller authorization without duplicating UI prose

`retryRun` MUST enforce thread ownership (`thread_not_found` or `not_thread_owner` when `input.threadId` is given; when omitted, reuse `run.threadId` only if live in `analysisId` and owned by the caller, else no thread). It MUST launch the same `planId` through the plan launch path with `retriedFromRunId: input.runId`, caller `identity`/`auth`, and provenance `run-retry`, returning `plan_already_running` if an active run exists, and appending no synthetic chat prose.

#### Scenario: Retrying a failed run starts a new linked run under caller authorization

- **GIVEN** a failed run `r-1` of plan `pln-0000000a` in analysis `a1`
- **WHEN** a person calls `retryRun` with `{ attemptId, analysisId: "a1", projectId: "p1", runId: "r-1", threadId: "t1", identity, auth }`
- **THEN** `RunAuthorizer.authorize` is called with the caller's `auth` and scope
- **AND** a new run `r-2` starts with the same plan `pln-0000000a` and `retriedFromRunId === "r-1"`
- **AND** the result is `ok({ runId: "r-2", retriedFromRunId: "r-1", planId: "pln-0000000a" })`
- **AND** no synthetic chat message is appended to `t1`

#### Scenario: Retrying a run without explicit threadId never subscribes another user's private thread

- **GIVEN** a failed run `r-1` originally launched from user `u-1`'s thread `t-1`
- **WHEN** user `u-2` calls `retryRun` on `r-1` without specifying `threadId`
- **THEN** a new run starts linked to `r-1` with `threadId: null`
- **AND** `t-1` receives no subscription

#### Scenario: Authorization refusal fails the reserved run cleanly

- **GIVEN** a `RunAuthorizer` that refuses authorization
- **WHEN** a person calls `retryRun` on a failed run `r-1`
- **THEN** `retryRun` returns `not_authorized` (or `suspended`)
- **AND** the reserved run row is marked `failed` so the active-plan slot is not leaked

#### Scenario: Existing active run returns plan_already_running refusal

- **GIVEN** a failed run `r-1` of plan `pln-0000000a` and an already-running run `r-active` of `pln-0000000a`
- **WHEN** a person calls `retryRun` on `r-1`
- **THEN** the result is `err({ type: "plan_already_running", planId: "pln-0000000a", activeRunId: "r-active" })`
- **AND** no third run row is inserted
