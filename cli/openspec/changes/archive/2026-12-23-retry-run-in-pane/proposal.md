# Proposal

## Why

A person cannot retry a run in the terminal UI. The action `[d] Diagnose / Retry in chat` of the run detail only fills a chat message, and an agent must then plan the run again. The server has a direct retry (`POST {A}/run/:runId/retry`), which starts the same plan again and uses the completed steps of a partial or canceled run.

## What Changes

- The run detail gets the action `[r] Retry` for a failed, partial, or canceled run that has a plan. It starts the new run and opens its detail.
- The action `[d] Diagnose / Retry in chat` gets the name `[d] Diagnose in chat`, because it does not retry a run.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `tui-layout`: the retry of a run in the run detail.
- `sidebar-live`: the recovery actions of the run detail.

## Impact

- `src/client/runs.ts`, `src/tui/layout/run_detail_pane.tsx`, `src/tui/layout/detail_pane.tsx`, and the fixtures of the design gallery.
- No change of the server or of the API.
