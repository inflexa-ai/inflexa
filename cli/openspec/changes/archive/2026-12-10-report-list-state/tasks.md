# Tasks

## 1. The thread list

- [x] 1.1 `ThreadList` holds `ListedThreadSummary` (`ThreadSummary` with `reportPage`), and the list route of the threads gives it from the listed thread. Make sure with a route test of each scenario of "A report thread in the list carries the state of its page", over the store fake of the route tests. The harness tests cover the query.

## 2. The artifact list

- [x] 2.1 `ArtifactEntry` gains `ownerKind` and `threadId`. Make sure with a route test of the scenario "A file of a report session names its session".

## 3. Close

- [x] 3.1 Run `bun run typecheck`, `bun run lint`, and the changed test files through `bell-labs permit --`.

## 4. Review round 3

- [x] 4.1 `reclaimReportPages` deletes the ledger rows under each report folder that it removed. Make sure with the route tests of the scenarios "A purge that removes the files" and "A purge that keeps the files".
