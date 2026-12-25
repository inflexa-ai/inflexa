# Proposal

## Why

A view never refuses a message. The check of a view wrote the whole view as JSON before it applied its limit, thus a very deep view failed the message of its own sender.

## What Changes

- The check measures the JSON of a view and stops at its limit. It writes no JSON of the view for the measure.
- The limit of 65,536 characters stays the same. A view over it keeps its screen, with a note in `cut`.

## Capabilities

### Modified Capabilities

- `workbench-view`: a view of any depth and any size never refuses a message.

## Impact

- `harness/src/contracts/turn-references.ts`. No API change, no migration, no config key.
