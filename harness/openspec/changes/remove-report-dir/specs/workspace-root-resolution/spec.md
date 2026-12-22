# Spec Delta

## MODIFIED Requirements

### Requirement: The workspace root is resolved through an embedder-supplied seam

The harness SHALL derive every host-side workspace path through a single construction-time dependency, `resolveWorkspaceRoot(resourceId) → Promise<absolute path>`, supplied by the embedder at the composition root and closed over once at workflow registration. The seam is async. Thus a realization can read durable host state, for example a marker file on a network mount, and the event loop of the host does not stop while the read waits. The returned path IS the analysis workspace tree root: the harness joins its own interior layout (`data/`, `runs/{runId}/{stepId}/…`, `report-sessions/`) directly onto it, with no `{resourceId}` path segment on the host. No harness module SHALL accept or derive a global session base (`sessionsBasePath` / `sessionPath` / `SESSION_PATH`).

#### Scenario: All consumers derive from the resolver

- **WHEN** any harness surface needs a host path for resource `A` (sandbox mount source, post-step summary write, synthesis persist, data-profile scratch, report-session page dir, workspace filesystem read)
- **THEN** the path SHALL be `resolveWorkspaceRoot("A")` joined with a tree-relative subpath, and no other base SHALL be consulted

#### Scenario: Roots vary per resource within one process

- **GIVEN** one registered process whose embedder maps resource `A` to `/projects/x/.inflexa/analyses/a` and resource `B` to `/projects/y/.inflexa/analyses/b`
- **WHEN** workflows for both resources run
- **THEN** each resource's files land under its own root — the single registration does not force a shared base
