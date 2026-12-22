# Design

## Context

The protocol, the responsibility map, and the questions for the user are in `harness/openspec/changes/run-launch-intents/design.md`. This change makes the CLI use it.

## Decisions

- **The token turns the intent on.** `triggerAnalysisRun` mints one token inline and passes it on. It writes and deletes no intent itself, because the launcher does. PR #1095 added three operations to the injected calls of `triggerAnalysisRun`. This change replaces `updateRunStatus` with `failRunDispatch` and adds none.
- **Fail, then revoke.** Main revokes first. A stop between the two then leaves an intent whose session is revoked, and the boot would start it.
- **The suite blocks the start with a table lock.** The parent holds `SHARE` on `dbos.workflow_status` after the run row appears, and the child starts its launch only when it sees that lock. The parent then waits for the intent, sends `SIGKILL`, ends the backend that waits for the lock, and releases the lock. DBOS can then read and not insert, thus the kill always lands in the window. The product code gets no delay hook.
- **The fail branch is a harness test**, because it needs a run whose grace ended, and CI does not run this suite.

## Risks / Trade-offs

- [The lock also blocks other inserts of the launch child] → The child has one workflow to start at that moment, and the kill comes at once.
