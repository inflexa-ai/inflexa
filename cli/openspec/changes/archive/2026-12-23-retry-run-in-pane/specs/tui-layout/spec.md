# tui-layout Specification

## ADDED Requirements

### Requirement: The run detail retries a run that did not succeed

The run detail MUST offer the action `[r] Retry` for a `failed`, `partial`, or `canceled` run with a plan, and for no other run. The key `r` and a click MUST send `POST {A}/run/:runId/retry` with an `attemptId` and no `threadId`. When the server started the run, the pane MUST open the detail of the new run. The action that fills a chat message MUST have the label `[d] Diagnose in chat`.

#### Scenario: Retry a failed run

- **GIVEN** the detail of a failed run with a plan
- **WHEN** the person presses `r`
- **THEN** the server gets one retry of that run, and the pane opens the new run

#### Scenario: A run that gives no retry

- **WHEN** the detail shows a running run, a completed run, or a failed run with no plan
- **THEN** the pane shows no retry, and `r` sends no retry

#### Scenario: A paused run

- **GIVEN** a run with paused work
- **WHEN** the person presses `r`
- **THEN** the paused work resumes, and the server gets no retry

### Requirement: A retry in the run detail starts at most one run

While a retry waits for its answer, a second press MUST send nothing. Each retry of one opened run MUST carry the same `attemptId`. A refusal and a lost answer MUST show their message in the detail of that run, and the action MUST stay.

#### Scenario: The server refuses the retry

- **GIVEN** a failed run whose plan has an active run
- **WHEN** the person presses `r`
- **THEN** the pane shows the message of the server, stays on the failed run, and still offers the retry

#### Scenario: The answer is lost

- **GIVEN** a retry whose answer did not arrive
- **WHEN** the person presses `r` again
- **THEN** the second request has the `attemptId` of the first

#### Scenario: Two presses

- **WHEN** the person presses `r` two times before the server answers
- **THEN** the server gets one request

#### Scenario: Another run opens before the answer

- **GIVEN** a retry that waits for its answer
- **WHEN** the person opens another run, and the answer then arrives
- **THEN** the pane stays on the other run, and a refusal or a lost answer does not show in the detail of that run
