# Proposal

## Why

A Reports tab of a host lists each report session of an analysis with the state of its page (issue #1004). Today a host asks one time for each report to get that state. The Results list of a host groups files by run. A file that a session wrote outside a run has no ledger row, thus no list shows it or names its session.

## What Changes

- `listThreads` gives each thread of the page a `reportPage`: `null` for a thread that is not a report session, else one of `none` (no draft document), `draft` (a draft document and no recorded version), or `recorded` (a recorded version, with its id and its time). The same page query reads it, thus no request is added.
- `cortex_artifacts` gains the owner of each file: `owner_kind` (`run`, `thread`, or `analysis`, the owner kinds of Nexus) and `owner_id` (the thread id of a thread owner, else `NULL`, because `source_run` holds the run, as in Nexus). The migration gives each existing row of a run the owner `run` through a column default, and each `input` row the owner `analysis`. The `role` column keeps only the kind of file.
- The harness writes a `cortex_artifacts` row for each file that reaches the session-file notice: role `step_output`, no run, no step, and the owner of the write (`SessionFileOwner`), the same owner that the notice of the host receives. The host notice `syncSessionFile` stays optional and runs as before.
- A session row never replaces a run row of the same path, and a step registration of a path replaces a session row.
- `queryArtifactPage` gives `ownerKind` and `threadId` for each entry, as the artifact list of Nexus does.
- The report pin (`pinReportSnapshot`) selects the run rows and the `input` rows, thus the membership of a report does not change.
- `purgeThread` gives each row of a thread that it erases to the owner `analysis`, and keeps the row. The record of a report version removes the rows of the derived tables that it prunes.
- **BREAKING** (contract): `ArtifactPageEntry` gains `ownerKind` and `threadId`. A `step_output` entry can have no run.
- **BREAKING** (contract): `RegisterArtifactInput` admits a run and a step only on a step role, and requires them there. The `state` deep path loses `upsertArtifact`, which no embedder calls.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `harness-thread-store`: `listThreads` gives the page state of each report. `purgeThread` gives the ledger rows of the subtree to the analysis.
- `session-file-sync`: each session file gets a ledger row, also when no host notice is bound.
- `artifact-manifest`: the ledger holds the owner of each row and the session rows, a run row wins over a session row, and the page read gives `ownerKind` and `threadId`.
- `cortex-state-layer`: the `cortex_artifacts` schema gains `owner_kind` and `owner_id`.
- `report-snapshot`: the pin selects the run rows and the input rows.
- `report-session-agent`: the prune of a derived table removes its ledger row.
- `report-versions`: a record stamps its time.

## Impact

- Code: `src/memory/thread-store.ts`, `src/state/artifacts.ts`, `src/state/schema.ts`, `src/state/report-versions.ts`, `src/state/index.ts`, a new migration under `src/state/migrations/` and its entry in `src/state/migrations/index.ts`, `src/runtime/assemble.ts`, `src/workspace/session-files.ts`, `src/tools/script/scratch.ts`, `src/tools/report-session/script-tools.ts`, `src/tools/report-session/record-version.ts`, `src/agents/report-session-agent.ts`, `src/agents/conversation-agent.ts`, `src/tools/workspace/mutator.ts`, and the exports of `src/index.ts`.
- Embedders: the cli maps the new fields to its wire (a cli change of the same name). Cortex runs the migration at its harness upgrade and gets session rows in its ledger. Its Nexus sync reads only the rows of one run step (`queryUnsyncedStepArtifacts`). Its `syncSessionFile` notice runs for each write, with the same owner as the ledger row. A write again of the same bytes (a step or a tool call that runs again) also calls it, because the notice of the first write can be lost in a crash. Nexus answers that registration with the existing row, and a file that Nexus holds gets no second upload. Thus what cortex sends to Nexus does not change.
- Files that a session wrote before this change get no row (no backfill).
