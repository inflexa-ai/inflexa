# Tasks

- [x] 1.1 The failing tests (database): a launch that commits after the purge collected the workflows, with a plan that existed and with a new plan. The second purge removes the workflow, the run, the thread of the run agent, and the subscription.
- [x] 1.2 The lock of the analysis in `lockForLaunch` and in the purge, `READ COMMITTED`, and the second read (database). Verify: the tests of 1.1, a purge that waits for a launch, a launch that waits for a purge, and a report write beside a purge with no deadlock.
- [x] 1.3 The notes of `purge-analysis.ts` and of `lockForLaunch`. Verify: they agree with the spec.
