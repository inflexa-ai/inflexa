## Why

A wake turn asks the host for the credential of the thread. When the host gives none, the read falls back to the cache of the process, which still holds the credential of the last open of a person. Thus a late event starts a turn on a thread whose credential the host took away, for example after the end of an analysis.

## What Changes

- With a function of the host, "no credential" is the answer for a wake. The thread then waits for a person.
- The host can also take the credential away between the claim and the start of the wake turn. That turn ends as refused before it does any work: its items wait for a person, and it sends no model request. A read that fails does the same.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `chat-turn`: the answer of the host wins over the cache for a wake turn, and a wake turn with no credential is refused.

## Impact

- `src/loop/turn-credentials.ts` and `src/app/chat-turn-workflow.ts`. No migration.
- A host with a function that gives no credential for a thread gets no wake there, also while the process still holds the credential of a person. A host with no function sees no change.
