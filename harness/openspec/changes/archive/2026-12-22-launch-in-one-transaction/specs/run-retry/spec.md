## ADDED Requirements

### Requirement: The attempt id of a retry is the id of its run

A direct retry MUST require an `attemptId` UUID. The run of the retry MUST have that id, in lower case, as its `run_id` and thus as its workflow id. A replay of the attempt MUST give that run, also after the run ended, and it MUST NOT authorize, start, or write anything. An attempt that started nothing MUST leave nothing, thus a replay of it is a new launch.

#### Scenario: An accepted response is lost

- **GIVEN** a retry that started a run, and the caller lost the response
- **WHEN** the caller repeats the request after that run ended
- **THEN** the result gives the original `runId`, `retriedFromRunId`, and `planId`
- **AND** the attempt has one run, one workflow, and one authorization that stays

#### Scenario: Concurrent requests of one attempt

- **WHEN** two requests of the same attempt overlap
- **THEN** the two requests give the same run, and one workflow exists
- **AND** the authorization of the request that committed nothing is revoked

#### Scenario: A replay follows an authorization refusal

- **GIVEN** a retry whose authorization was refused
- **WHEN** the caller repeats the request with the same attempt id
- **THEN** the harness authorizes the request again, and starts the run or gives the new refusal

#### Scenario: A person starts a new retry

- **GIVEN** the run of a retry attempt that ended
- **WHEN** a caller uses a new attempt id for an eligible source run
- **THEN** the launch rules apply, and a new run can start

### Requirement: A replay of an attempt matches its run

The harness MUST compare the analysis, the person, and the source run of the request with the run that has the attempt id. When the request names a thread and the run has one, the two MUST be equal. A mismatch MUST give `retry_attempt_conflict` with no information about the run. The host MUST check the execute access before each retry request.

#### Scenario: An attempt id is replayed with different inputs

- **GIVEN** a retry that started a run
- **WHEN** a request repeats the id with a different analysis, person, source run, or thread
- **THEN** it gets `retry_attempt_conflict`, and it starts no work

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

#### Scenario: A person archives the thread during the authorization of a retry

- **GIVEN** a retry whose thread is live at the start of the request
- **WHEN** a person archives the thread before the run commits
- **THEN** a retry that named the thread gives `thread_not_found` and starts nothing, and a retry that named no thread starts with `threadId: null`

#### Scenario: Retrying a run without explicit threadId never subscribes another user's private thread

- **GIVEN** a failed run `r-1` originally launched from user `u-1`'s thread `t-1`
- **WHEN** user `u-2` calls `retryRun` on `r-1` without specifying `threadId`
- **THEN** a new run starts linked to `r-1` with `threadId: null`
- **AND** `t-1` receives no subscription

#### Scenario: Authorization refusal leaves no run

- **GIVEN** a `RunAuthorizer` that refuses authorization
- **WHEN** a person calls `retryRun` on a failed run `r-1`
- **THEN** `retryRun` returns `not_authorized` (or `suspended`)
- **AND** no run row and no workflow exist, and the plan is free

#### Scenario: Existing active run returns plan_already_running refusal

- **GIVEN** a failed run `r-1` of plan `pln-0000000a` and an already-running run `r-active` of `pln-0000000a`
- **WHEN** a person calls `retryRun` on `r-1`
- **THEN** the result is `err({ type: "plan_already_running", planId: "pln-0000000a", activeRunId: "r-active" })`
- **AND** no third run row is inserted

## REMOVED Requirements

### Requirement: A retry attempt has one run

**Reason**: The run row and its workflow commit together, thus no reservation without a workflow exists.

**Migration**: See "The attempt id of a retry is the id of its run".

### Requirement: An attempt binds to the original caller scope and request

**Reason**: The run row and its workflow commit together, thus no reservation without a workflow exists.

**Migration**: See "A replay of an attempt matches its run".

### Requirement: Each dispatch of a plan run holds a token

**Reason**: The run row and its workflow commit together, thus no reservation without a workflow exists.

**Migration**: None.

### Requirement: A failed start frees the plan slot

**Reason**: The run row and its workflow commit together, thus no reservation without a workflow exists.

**Migration**: None.

### Requirement: The workflow of a run works only under the current token

**Reason**: The run row and its workflow commit together, thus no reservation without a workflow exists.

**Migration**: None.

### Requirement: A claimed run takes no dispatch write

**Reason**: The run row and its workflow commit together, thus no reservation without a workflow exists.

**Migration**: None.

### Requirement: A new dispatch revokes the mandate that it replaces

**Reason**: The run row and its workflow commit together, thus no reservation without a workflow exists.

**Migration**: None.

### Requirement: The boot repair ends a run whose workflow did no work

**Reason**: The run row and its workflow commit together, thus no reservation without a workflow exists.

**Migration**: None.
