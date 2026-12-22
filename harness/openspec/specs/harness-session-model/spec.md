# harness-session-model Specification

## Purpose

Defines the session value objects carried through the core agent loop,
providers, tools, and DBOS workflows. Core models caller identity and durable
run identity without depending on a host's auth system.

This is one face of the OSS-core / managed split: core is a host-agnostic
library behind a small set of injected capability seams, runnable with
filesystem/no-op defaults, and core never branches on which realization is
bound. The session reflects that line. `Credential` and `AuthContext` are opaque
branded values whose concrete shape is an embedder refinement — core forwards
them but never inspects, downcasts, or pattern-matches on them, so the "never
branch on credential kind" promise is type-enforced. `Identity` carries `user`
and `org` (the organization is part of who acts; local hosts set both to
`"local"`). The session carries no top-level `credential`
field: the opaque `auth` capability is the *sole* carrier of credential behind a
session, and an embedder reads it via a single contained `getAuth` cast per
adapter while the OSS build supplies a trivial empty `auth` (`makeLocalAuth`). The one place credential kind matters —
minting a fresh run credential versus reusing an existing one — lives at the
`RunAuthorizer` seam, not in core tools. Request headers live on no session.
The provider gets them at the call site from the optional
`resolveRequestHeaders` hook of the host (see the host-hooks spec).

## Requirements

### Requirement: Request identity is composed of typed value objects

Core SHALL model request identity as immutable value objects: `Identity`,
`Scope`, opaque `Credential`, `Provenance`, optional `RunFrame`, and opaque
`AuthContext`. Optional concerns SHALL be modeled as whole present-or-absent
sub-objects, never as optional fields sprinkled on a flat struct.

`Scope` SHALL be a union of two kinds: `{ kind: "analysis"; analysisId; projectId; threadId? }`
for the work of an analysis, and `{ kind: "index_root"; indexRootId }` for the profile of one index root,
which belongs to no analysis and to no project. `projectId` SHALL be required on the analysis kind.

`Identity` SHALL carry `user` and `org` (both required strings) naming who acts
and in which organization. Managed hosts SHALL set `identity.org` to the user's
organization; local hosts (CLI) SHALL set `identity.org` to `"local"`.

#### Scenario: Managed session carries organization on Identity

- **WHEN** a managed host builds a session for user `u1` in organization `org-a`
- **THEN** `session.identity` holds `{ user: "u1", org: "org-a" }`

#### Scenario: Local session sets local organization on Identity

- **WHEN** a local host builds a session
- **THEN** `session.identity` holds `{ user: "local", org: "local" }`

#### Scenario: An analysis scope resolves to an analysis resource

- **WHEN** a `Scope` of kind `analysis` is constructed with an `analysisId`
- **THEN** `scopeResource(scope)` returns `{ resourceType: "analysis", resourceId: analysisId }`

#### Scenario: threadId lives only on the analysis scope

- **WHEN** the `Scope` type is inspected
- **THEN** `threadId` is an optional field of the `analysis` scope

#### Scenario: An analysis scope names its project

- **WHEN** a `Scope` of kind `analysis` is constructed without a `projectId`
- **THEN** the code fails to compile

#### Scenario: A source scope resolves to a source resource

- **WHEN** a `Scope` of kind `index_root` is constructed with an `indexRootId`
- **THEN** `scopeResource(scope)` returns `{ resourceType: "index_root", resourceId: indexRootId }`

### Requirement: Credential and AuthContext are opaque to core

`Credential` and `AuthContext` SHALL be opaque branded values. Core SHALL
forward them to seams and providers but SHALL NOT inspect, downcast, or branch
on their concrete host-specific shape.

#### Scenario: Local auth carries no host fields

- **WHEN** `makeLocalAuth()` is used to build a local session
- **THEN** the resulting auth value satisfies `AuthContext`
- **AND** core code cannot read host-specific fields from it

### Requirement: Two lifetime-typed session bundles

Core SHALL expose exactly two session bundles: `RequestSession` for live
request work and `RunSession` for durable workflow work. `RequestSession`
SHALL NOT carry a `RunFrame` and SHALL NOT be JSON-serialized into durable
state. `RunSession` SHALL carry a `RunFrame` and SHALL be the only session type
accepted by async/durable workflow APIs.

#### Scenario: A RequestSession has no RunFrame

- **WHEN** a `RequestSession` is constructed for a live request
- **THEN** it carries no `RunFrame`

#### Scenario: Durable APIs require RunSession

- **WHEN** a caller attempts to start durable work with a `RequestSession`
- **THEN** the code fails to compile, because durable APIs accept only `RunSession`

#### Scenario: Neither bundle carries billing headers

- **WHEN** either bundle is inspected
- **THEN** it contains no resolved billing header map

### Requirement: The agent loop, provider, and tools accept AgentSession

The agent loop (`runLoop`), the provider seams, and `ToolContext` SHALL each accept an `AgentSession` structural view. Both `RequestSession` and `RunSession` SHALL satisfy that view so the same agent path can run under a live request or inside a workflow.

#### Scenario: A RunSession runs the same agent path as a RequestSession

- **GIVEN** the agent loop and provider seam typed on `AgentSession`
- **WHEN** a `RunSession` is passed where a `RequestSession` flows in chat
- **THEN** it type-checks and runs the same loop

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

### Requirement: Sub-agent derivation changes provenance; step derivation changes runFrame

Core SHALL expose two pure derivation helpers:

- `forSubAgent(session, agentId)` sets the child `agentId` and appends it to `callPath`.
- `forStep(parent: RunSession, stepId: string)` sets `runFrame.stepId`.

Sub-agent provenance and step framing are independent: a child workflow that
internally calls `forSubAgent` does so on top of a `forStep`-derived parent
session.

#### Scenario: A sub-agent session appends to callPath

- **GIVEN** a session whose `callPath` is `["conversation-agent"]`
- **WHEN** a child session is derived via `forSubAgent(session, "literature-reviewer")`
- **THEN** the child `callPath` is `["conversation-agent", "literature-reviewer"]`

#### Scenario: forStep sets stepId and leaves identity intact

- **GIVEN** a parent `RunSession` with `runFrame = { runId: "r1" }`
- **WHEN** `forStep(parent, "step-A")` is called
- **THEN** the returned `RunSession` has `runFrame = { runId: "r1", stepId: "step-A" }`

### Requirement: RunAuthorizer supports out-of-band revocation by the persisted mandate id

`RunAuthorizer` SHALL expose `revokeByMandateId(ref: { mandateId: string; auth: AuthContext }, reason: string)` for paths that hold no `RunSession` — external cancellation, where only the mandate id survives on `cortex_runs`. The `ref` SHALL carry the caller's opaque `AuthContext`; the harness never inspects it. It is a notice. The local/OSS realization SHALL no-op, because it records no reference.

#### Scenario: Local authorizer no-ops

- **WHEN** `createLocalRunAuthorizer().revokeByMandateId({ mandateId, auth }, reason)` is called
- **THEN** it resolves without side effects

#### Scenario: Out-of-band cancel revokes by the mandate id

- **WHEN** the run canceler converges a run whose row carries a `mandate_id`
- **THEN** it calls `revokeByMandateId` with that id and the cancelling session's `auth`, never reconstructing a `RunSession`

### Requirement: The run session is a durable reference, and the authorizer follows the pause of the work

A `RunSession` SHALL hold a durable reference to the run credential, not a time-bound secret, because a run and a profile have no time limit. `RunAuthorizer` SHALL expose `suspend(runSession, reason)`, a notice for work that waits for a person, and `renew(runSession, auth)`, a gate for a person who resumes the work. Ownership SHALL NOT change either call. The local/OSS realization SHALL no-op both.

#### Scenario: Local authorizer no-ops a suspend and a renew

- **WHEN** `createLocalRunAuthorizer()` gets `suspend(runSession, reason)` or `renew(runSession, auth)`
- **THEN** each resolves `ok` without side effects

### Requirement: A stored session always carries its project

The stored-session schemas of the input of a workflow body and of the run session of a paused row SHALL require `projectId` on an analysis scope. The harness SHALL read `scope.projectId` only to key and to search the rows of the file index of the project: for the view, it gives the session to the port, and the embedder resolves the project.

#### Scenario: A stored session without a project is refused

- **GIVEN** a paused row whose stored session has no `projectId`
- **WHEN** the harness reads the row
- **THEN** the read fails with a schema error, and the harness resumes nothing

#### Scenario: A paused row keeps the project

- **WHEN** the harness stores a paused row of a session of project `P`
- **THEN** a read of the row gives a session with `projectId: "P"`

### Requirement: The workflows of the old release end once

A workflow that a release before this change stored SHALL NOT be resumed. The first migration of the release SHALL cancel each such workflow that is not terminal, end its rows the same as a stop, and delete each paused row, once, before the launch of the engine.

#### Scenario: The migration of the release ends the old workflows

- **GIVEN** a paused run and a running profile that a release before the change stored
- **WHEN** the first migration of the release runs
- **THEN** both workflows are `CANCELLED`, the run row and the profile row are `failed`, no paused row is left, and the work list of the analysis reads with no error

### Requirement: The project of an analysis is stable while the analysis has work

The embedder SHALL keep the project of an analysis the same while the analysis has active or paused work, because each session of that work carries the project.

#### Scenario: A move with paused work is refused

- **GIVEN** an analysis with a paused run
- **WHEN** the embedder is asked to move the analysis to another project
- **THEN** the embedder refuses the move, and the project of the analysis stays

### Requirement: A stored session of a source scope is read back

A paused row and the input of a workflow body SHALL store and read back a session of the `index_root` scope with its `indexRootId`.

#### Scenario: A paused source profile is read back

- **GIVEN** a profile of the source `src1` that waits for a timer retry
- **WHEN** the harness reads its paused row
- **THEN** the run session has the scope `{ kind: "index_root", indexRootId: "src1" }`
