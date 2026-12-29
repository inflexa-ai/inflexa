## Why

A page of the app said "Results 6" for 2 results, because the count held the scripts and the logs. The app had a rule of its own for the list, and no route gave that number.

## What Changes

- `GET {A}/artifacts` gives `results` beside `total`, and `isResult` on each row. Each run gives `resultCount` beside `artifactCount`.
- The harness decides what a result is, one time for the count and for the row.

## Capabilities

### Modified Capabilities

- `local-server`: the list of the artifacts and the summary of a run count the results.

## Impact

- `src/api/artifacts.ts`, `src/api/runs.ts`, `src/server/routes/artifacts.ts`, `src/server/routes/runs.ts`. `API_VERSION` goes up, because the shape of an answer changes.
