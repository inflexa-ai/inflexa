# Tasks

## 1. Plan replay

- [x] 1.1 Reserve, authorize, and launch with one dispatch token, and fail under it before the revoke. Verify with the tests of `triggerAnalysisRun`

## 2. Crash-recovery suite

- [x] 2.1 Stop the launch-window trial between the intent and the workflow row under a table lock, and empty the list of known divergences. Delete the code that only the old entry used. Verify with the report tests
- [x] 2.2 Run `bun run test:crash-recovery` against the linked harness and verify that it exits 0
