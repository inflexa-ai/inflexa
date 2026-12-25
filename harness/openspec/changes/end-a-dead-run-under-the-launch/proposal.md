# Proposal

## Why

A launch ends an active run of its plan whose workflow is dead. That end must close the charge and revoke the authorization, also when the run waited for a person and its authorization is suspended.

## What Changes

- The end of a dead run acts under the session of the launch, as a cancel acts under the session of its person.
- `EndDeadRun` takes that session.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `run-cancellation`: the session of the end of a dead run.
- `run-launch`: the launch gives its session to that end.

## Impact

`harness/src/execution/run-canceler.ts` and `harness/src/tools/execute-analysis.ts`. No migration. A host that gives `endDeadRun` in a test can keep a function with fewer parameters.
