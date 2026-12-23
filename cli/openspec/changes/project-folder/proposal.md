# Proposal

## Why

A project that a person makes by name has no folder. Its first analysis thus gets a refusal, and the app must ask for a folder. A person who starts with a question does not think about folders.

## What Changes

- The first analysis of a project with no folder gets the new folder `~/Inflexa/<project>`. The server makes it.
- The new folder becomes the home folder of the project.

The terminal UI and `inflexa new` send a folder, thus they do not change.

## Capabilities

### New Capabilities

None.

### Modified Capabilities
- `analysis-service`: the folder of a new analysis whose project has none.

## Impact

- `createAnalysis`, `insertAnalysis`, and a rule for the folder name. No migration, and no change of a body.
