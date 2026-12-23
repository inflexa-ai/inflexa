# Proposal

## Why

An app shows a person what happened in an analysis: the runs, the reports, the findings, and the figures. The managed host has the SQL of that timeline, over the tables of the harness. The CLI needs the same timeline. A copy in each host would drift, and a change of the tables of the harness already broke the copy of the managed host one time.

## What Changes

- The harness gives one page of the timeline of an analysis: `queryAnalysisTimeline`. The page holds its events and an opaque cursor of the next page.
- The event types and the list of the kinds are types of the harness, thus each host has one wire form.

## Capabilities

### New Capabilities
- `analysis-timeline`: the events of an analysis, their order, their sources, and their pages.

### Modified Capabilities

None.

## Impact

- Harness: `state/timeline.ts` and its exports. No table and no migration.
- CLI: a route over the page (the change `local-analysis-routes` in `cli/openspec`).
- Managed host: it can delete its copy of the query and of the cursor. Its answer does not change.
