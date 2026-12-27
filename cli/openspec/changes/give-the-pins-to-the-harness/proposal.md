# Proposal

## Why

The harness can show the pinned findings of a project to the chat agent. The local app holds the pins in SQLite, and the harness does not know them.

## What Changes

- The CLI binds the gate `listPinnedFindings` of the harness over its pins.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `project-view`: the CLI gives the pinned findings of the project of a session.

## Impact

- `cli/src/modules/project/project.ts`, `cli/src/modules/harness/runtime.ts`. It needs the harness with the gate.
