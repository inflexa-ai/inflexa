# Spec Delta

## MODIFIED Requirements

### Requirement: Request identity is composed of typed value objects

Core SHALL model request identity as immutable value objects: `Identity`,
`Scope`, opaque `Credential`, `Provenance`, optional `RunFrame`, and opaque
`AuthContext`. Optional concerns SHALL be modeled as whole present-or-absent
sub-objects, never as optional fields sprinkled on a flat struct.

`Scope` SHALL be a union of two kinds: `{ kind: "analysis"; analysisId; projectId; threadId? }`
for the work of an analysis, and `{ kind: "source"; sourceId }` for the profile of one source,
which belongs to no analysis and to no project. `projectId` SHALL be required on the analysis kind.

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

- **WHEN** a `Scope` of kind `source` is constructed with a `sourceId`
- **THEN** `scopeResource(scope)` returns `{ resourceType: "source", resourceId: sourceId }`

## ADDED Requirements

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

A paused row and the input of a workflow body SHALL store and read back a session of the `source` scope with its `sourceId`.

#### Scenario: A paused source profile is read back

- **GIVEN** a profile of the source `src1` that waits for a timer retry
- **WHEN** the harness reads its paused row
- **THEN** the run session has the scope `{ kind: "source", sourceId: "src1" }`
