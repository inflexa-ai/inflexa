## MODIFIED Requirements

### Requirement: RunAuthorizer is the sole constructor of RunSession

`RunAuthorizer.authorize(input)` SHALL be the only seam that produces a
`RunSession`. It takes a single `AuthorizeRunInput` (`{ auth, scope, provenance, frame, pinnedVersionIds? }`).
The launch of a plan MUST give `pinnedVersionIds`: the version id of each skill of
each agent of the run snapshot and of its run agent, and each template version id of
the snapshot, once each and sorted. It gives the list also when it is empty. A skill
pinned by hash has no version id. Work with no snapshot, for example a data profile,
MUST give no `pinnedVersionIds`. Thus a host can bind the mandate of a run to the
versions that the run reads.
It is a gate, as the host-hooks spec defines it, and it returns
`ResultAsync<AuthorizedRun, GateFailure>`, with `AuthorizedRun` as `{ runSession, mandateId }`. `mandateId` is the
reference that ends the authorization without the `RunSession`, and it is `null` when the work
has none, or when the work borrows the mandate of a thread. The launch of a plan MUST write it to
the run row in the transaction of the launch. A realization writes nothing to the tables of the harness.

The work that holds a run mandate SHALL end it, whoever made the mandate. A realization
that makes a mandate and a realization that gets a mandate from its caller both own it.
Thus the terminal path of the work SHALL always call `revoke(runSession, reason)`, and a
realization with no mandate SHALL do nothing in `revoke`.

The local realization (`createLocalRunAuthorizer`) issues a durable session with
no remote mint and no revoke. Embedders may provide their
own realization, but workflow bodies SHALL NOT re-authorize; the `RunSession`
rides in workflow input and DBOS replay reconstructs it from input.

#### Scenario: A launch gives the pins of its snapshot

- **GIVEN** a plan with the step template `custom/my-de@1`, whose version id in the catalog of the analysis is `tv-1`
- **WHEN** a host launches the plan
- **THEN** the run authorizer gets `pinnedVersionIds: ["tv-1"]`

#### Scenario: Local authorizer issues a RunSession it does not own

- **WHEN** `createLocalRunAuthorizer().authorize(input)` is called
- **THEN** it gives `ok({ runSession, mandateId: null })`, with `runSession` carrying the requested `RunFrame`

#### Scenario: The terminal path revokes the mandate of the work

- **GIVEN** a run or a profile that reaches a terminal status
- **WHEN** the body runs its terminal path
- **THEN** it calls `revoke(runSession, reason)` with the run session of its input

#### Scenario: A refused authorization is a value

- **GIVEN** a realization that refuses the authorization
- **WHEN** a caller runs `authorize(input)`
- **THEN** the result is an `err` that carries a `GateFailure`
- **AND** the realization throws nothing

#### Scenario: Workflow bodies do not mint

- **WHEN** `executeAnalysis` or `sandboxStep` executes
- **THEN** no run authorization call is made inside the workflow body
