# Proposal

## Why

A read of a route that does not end holds a connection of the pool, and the app waits with no answer. When the slow reads hold each connection, the chat and the runs of the same server fail too.

## What Changes

- The runtime handle of the server has `reads` beside `pool`. The database stops each read of a route after 30 s.
- A route gives `reads` to each read. The writes and the work of the runtime keep `pool`.
- The answer of a read that passes the limit does not change: `internal_error`, or the degraded part of a page that already shows a failed read. The log names the read.

## Capabilities

### Modified Capabilities

- `local-server`: a read of a route has a time limit.

## Impact

- `cli/src/modules/harness/runtime.ts`, `cli/src/server/http.ts`, and the routes that read Postgres. No change of a body, thus `API_VERSION` stays.
