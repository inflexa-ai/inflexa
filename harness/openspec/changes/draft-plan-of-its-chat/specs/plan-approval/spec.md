## MODIFIED Requirements

### Requirement: The harness approves a plan by its id

The harness MUST give a function that approves a plan by its id. It takes the analysis id, the thread id, the plan id, the newest run id, and the identity and the auth of the host. The newest run id is the newest run of the plan in the view of the person, or `null` when that view showed no run. The function gives `{ planId, runId, started, message }`, or a typed refusal. The function MUST NOT throw for any outcome below, and it MUST NOT call a model.

The function MUST refuse these cases before it launches anything:

- `thread_not_found`: the thread is absent, archived, or of a different analysis
- `plan_not_found`: the plan is unknown, of a different analysis, or a draft that the person does not see
- `superseded`: a newer plan of the analysis that the person sees names the plan as its parent. The refusal carries `supersededBy`, the id of the newest such plan.

Then the function MUST launch the plan through the launch function of a stored plan, with the newest run id that the host gave. The session of the launch MUST hold the identity and the auth that the host gave, and the scope of the analysis and the thread. Its provenance MUST be the agent `plan-approval`, with a call path of that one entry. A refusal of the launch MUST pass through as the refusal of the approval.

The function MUST read the time of the approval before the launch. The launch MUST put that time, the thread, and `approvedBy` (`input.identity.user`) into the input of the run. The launch MUST emit one `approve-plan` session event from them, with the `RunSession` of the run, directly after the commit. Thus a cancel before the start of the body loses no approval. The body of the run MUST emit the same event before any other work. Thus a crash of the host after the commit loses no approval. Each emit of one run holds the same values, and the consumer MUST drop the copies. When the launch gives `started: true`, the function MUST append the approval record to the thread. The result then holds the display message of the record as `message`.

When the launch gives `started: false`, a run of the plan is already active, or the view of the person was stale. `runId` then names the active run or the newest run of the plan. The function MUST NOT emit an event, and it MUST NOT append a record. `message` is then `null`.

A refusal emits nothing and appends nothing. A failed append of the record MUST NOT fail the approval, because the run started. The function then logs the failure, and `message` is `null`.

#### Scenario: An approval starts the run with no model call

- **GIVEN** a valid plan `pln-0000000a` of analysis `a1`, a live thread `t1` of `a1`, and no run of the plan
- **WHEN** a host approves `pln-0000000a` on `t1` with the newest run id `null`
- **THEN** the result has a new run id, `started: true`, and the display message of the record
- **AND** the run row holds the thread id `t1`
- **AND** no chat provider receives a request

#### Scenario: A replaced plan is refused

- **GIVEN** plan `pln-0000000a`, and plan `pln-0000000b` whose parent is `pln-0000000a`
- **WHEN** a host approves `pln-0000000a`
- **THEN** the result is the refusal `superseded` with `supersededBy` `pln-0000000b`
- **AND** no run row exists, the thread holds no new row, and the provenance sink receives no event

#### Scenario: A plan of a different analysis is refused

- **WHEN** a host approves a plan of analysis `a2` under analysis `a1`
- **THEN** the result is the refusal `plan_not_found`

#### Scenario: An archived thread is refused

- **WHEN** a host approves a plan on an archived thread of the analysis
- **THEN** the result is the refusal `thread_not_found`, and no run row exists

#### Scenario: A second approval of an active plan records nothing

- **GIVEN** plan `pln-0000000a` with the active run `r1`
- **WHEN** a host approves `pln-0000000a` with the newest run id `r1`
- **THEN** the result has the run id `r1`, `started: false`, and `message: null`
- **AND** the thread holds no new row, and the provenance sink receives no event

#### Scenario: A stale approval records nothing

- **GIVEN** plan `pln-0000000a` with the run `r1`, which ended
- **WHEN** a host approves `pln-0000000a` with the newest run id `null`
- **THEN** the result has the run id `r1`, `started: false`, and `message: null`
- **AND** no new run row exists, the thread holds no new row, and the provenance sink receives no event

#### Scenario: An approval of the newest view runs the plan again

- **GIVEN** plan `pln-0000000a` with the run `r1`, which ended
- **WHEN** a host approves `pln-0000000a` with the newest run id `r1`
- **THEN** the result has a new run id, `started: true`, and the display message of the record

#### Scenario: The approval event comes with the time before the launch

- **WHEN** a host approves a plan and the launch starts the run
- **THEN** the provenance sink receives the `approve-plan` event with the analysis id, the thread id, the plan id, the run id, `atMs`, and `approvedBy` equal to `input.identity.user`
- **AND** `atMs` is not later than the start of the launch

#### Scenario: A hidden revision does not stop an approval

- **GIVEN** plan `pln-0000000a` that a run names, and its revision `pln-0000000b` in a chat of another person that no run names
- **WHEN** a host approves `pln-0000000a` with its newest run id
- **THEN** a new run of `pln-0000000a` starts, and the result does not hold `pln-0000000b`
