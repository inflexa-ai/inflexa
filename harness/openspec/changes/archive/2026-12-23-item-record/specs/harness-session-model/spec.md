# Spec Delta

## MODIFIED Requirements

### Requirement: A stored session always carries its project

The stored-session schemas of the input of a workflow body and of the run session of a paused row SHALL require `projectId` on an analysis scope. The harness SHALL read `scope.projectId` only to key and to search the items and the notes of the project: for the view, it gives the session to the port, and the embedder resolves the project.

#### Scenario: A stored session without a project is refused

- **GIVEN** a paused row whose stored session has no `projectId`
- **WHEN** the harness reads the row
- **THEN** the read fails with a schema error, and the harness resumes nothing

#### Scenario: A paused row keeps the project

- **WHEN** the harness stores a paused row of a session of project `P`
- **THEN** a read of the row gives a session with `projectId: "P"`
