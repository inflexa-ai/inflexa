# Proposal

## Why

The harness removes the profile of an analysis. The CLI starts none since each project has its sources, but it still reads one: a route, two fields of the wire contract, a count of live work, and a gauge. Each read gives "no profile" for each analysis of this release.

## What Changes

- **BREAKING** The route `GET {A}/data-profile` goes. `GET {A}/chat-context` and the analysis list lose their profile field, and the activity of the server loses its count of profiles.
- The run stream serves runs only.
- The TUI marks no paused profile, because the paused work of an analysis holds none.
- The start sweep of the sources runs no reconcile of the profiles. The harness gives a dead profile the status `failed` at each read, thus a refresh of the source starts it again.
- The profile of a source and its view stay as they are. The usage report keeps the calls of earlier analysis profiles, because they are in the usage ledger.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `local-server`: the routes, the analysis list, the activity, the run stream, and the waiters of the paused work.
- `project-sources`: the start sweep.
- `harness-runtime`: the deps and the imports of the profile.
- `farm-composition`: what holds the farm of an analysis.
- `tui-harness-chat`: the paused work.
- `analysis-run-launch`: the proof of the recovery names the profile of a source.

## Impact

- The wire contract changes inside `API_VERSION` 12, which no release has yet. The desktop client of that version reads none of the removed fields.
- It needs the harness changes `remove-analysis-profile` and `index-root-profile-one-transaction`. The start sweep keeps its reconcile until the second one is in the same branch.
