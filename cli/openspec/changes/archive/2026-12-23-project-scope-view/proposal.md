# Proposal

## Why

The harness asks `resolveProjectView` for the view of a project with no analysis open, thus a person can search a project from its page. The CLI realizes that port, and it knew only the scope of an analysis and of an index root.

## What Changes

- The port of the CLI answers the scope of a project: its index roots, its newest 50 analyses, and each asked analysis of the project.
- No route and no view of the local app uses it yet.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `project-view`: the port answers the scope of a project.

## Impact

`modules/project/project.ts`, and the two queries of the siblings in `db/primary_query.ts`. No body of the local API changes.
