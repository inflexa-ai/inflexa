# Proposal

## Why

The harness no longer gives an analysis context to a chat turn (https://github.com/inflexa-ai/inflexa/issues/1028). The spec of the chat command still names it.

## What Changes

- The spec of the turn names no analysis context and no load of the analysis status.
- The callers of `upsertAnalysis` give no `context`.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `chat-command`: what the context of a turn holds.

## Impact

- `cli/src/modules/harness/dev/run.ts` and `cli/scripts/crash_recovery/`.
