# Proposal

## Why

A web app loads the contracts of the harness at its start, and it must load nothing else of the harness. The contract of the turn references loaded a helper of `lib/`.

## What Changes

- No module of `contracts/` loads a module of the harness outside `contracts/`. The shared import pipeline is the one exception, and its requirement stays.
- A test reads the imports of each contract.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `harness-embedder-exports`: the imports of the contracts.

## Impact

- `contracts/turn-references`: no export and no behavior changes.
