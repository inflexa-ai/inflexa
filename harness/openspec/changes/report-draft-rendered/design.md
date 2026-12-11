# Design

## Context

- The page statement of `listThreads` (`src/memory/thread-store.ts`) joins each report of the page to its row of `cortex_report_session_state` by the primary key, and reads only `document IS NOT NULL`.
- `preview_report` writes `index.html`, then stamps `rendered_document_hash`. The column is `NULL` before the first stamp, and no code sets it back to `NULL`. A change of the draft does not touch it.

## Goals / Non-Goals

**Goals:**

- A client of the list knows, for each draft report, if a preview rendered its page. The request for the page stays the check that the file is there now.

**Non-Goals:**

- No new field on `recorded`: a recorded report always has a page.
- No marker that tells a stale page from a fresh one.
- No read of the disk.

## Decisions

### `rendered` is `rendered_document_hash IS NOT NULL`

The lateral join of the session row reads one more boolean. The row is already read, thus the list costs no more statement and no more probe. The field is required on `draft`, thus a client needs no case for an absent key.

Alternative: a fourth state, for example `preview`. A client that asks if a draft exists then tests two states, and the issue asks for a field.

Alternative: compare the hash with the hash of the current draft. It answers a different question (is the page fresh), and it needs the JSONB document.

## Risks / Trade-offs

- [A delete of an analysis retires its folder before it purges the rows, thus after a failed purge the list gives `rendered: true` with no page until the person deletes again] → accepted: the state `recorded` has the same window, and a request for the page gives 404.
- [The stamp of the first preview fails after the page write] → `rendered` stays false until the next preview. The agent gets `stamp-failed` and runs the preview again.
