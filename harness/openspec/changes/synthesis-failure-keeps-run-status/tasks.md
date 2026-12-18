# Tasks

## 1. Tests first

- [x] 1.1 Add body tests for a synthesis failure after the end of the steps (completed, partial, all failed) and for a run agent failure before the end of the steps, and record their failure output before the fix
- [x] 1.2 Assert the terminal run observation status, the charge outcome, the revoke reason, and the thread items in each test of 1.1
- [x] 1.3 Assert that the terminal status of a `partial` run with a failed synthesis and of a `failed` run from a compute failure is a status that `retryRun` takes

## 2. Implementation

- [x] 2.1 Make `failRun` record the outcome before it cancels a step; verify with a test that the mark exists when the scheduler sees the canceled step
- [x] 2.2 Read the outcome mark in `run-agent.steps-ended` and give whether the run agent failed before the end of the steps; verify with the tests of 1.1
- [x] 2.3 Compute the override and the throw from the discriminator and the derived status; verify with the tests of 1.1
- [x] 2.4 Add the fixed synthesis failure note to `data-run-completed`; verify with a test that the note holds no text of the error
- [x] 2.5 Run `bun run format:file`, lint, typecheck, and the changed tests

## Workflow follow-up

- Bump `@inflexa-ai/harness` minor version.
- Sync and archive the change.
