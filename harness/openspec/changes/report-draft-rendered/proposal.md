# Proposal

## Why

A Reports tab shows the page of a draft report (issue #1017). The state `draft` of `reportPage` says that a draft document exists, not that a page exists. A session has a draft before its first preview, and a request for its page then fails.

## What Changes

- **BREAKING** (contract): the state `draft` of `ReportPageState` gains `rendered: boolean`. It is true when a preview of the session rendered a page, also when the draft changed after that.
- The page statement of `listThreads` reads the value from the session row that it already joins. The read stays at two statements.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `harness-thread-store`: the state `draft` of `listThreads` carries `rendered`.

## Impact

- Code: `src/memory/thread-store.ts`.
- No migration: `cortex_report_session_state.rendered_document_hash` exists.
- Embedders: the cli passes the field to its wire (a cli change of the same name). A host that passes `reportPage` through gives the field after its harness upgrade.
