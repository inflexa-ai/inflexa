# Proposal

## Why

A plain `bun test` that runs a database test file starts a Postgres container, and only the ryuk reaper removes it. Ryuk lists the containers with a limit of 10 s. When Docker answers later, ryuk stops and removes nothing. Thus the containers of old test runs stay on the machine of a developer.

## What Changes

- The test process that starts a container removes it, and its anonymous volume, at its end. The end can be a pass, a failure, `--bail`, or a kill.
- Ryuk stays as a second way.
- `stopTestContainer` goes, because nothing calls it.

## Capabilities

### Modified Capabilities

- `postgres-storage-backend`: the container fallback of the test setup removes its own container.

## Impact

- Only `harness/src/__tests__/setup/` and the documents of the harness. No product code. CI has its own Postgres and starts no such container.
