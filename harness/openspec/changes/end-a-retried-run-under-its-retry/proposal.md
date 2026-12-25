# Proposal

## Why

A retry of a paused run ends that run. The end must close its charge and revoke its authorization, also while the pause holds that authorization suspended.

## What Changes

- The end of the earlier run acts under the session of the retry, as a cancel acts under the session of its person.
- A cancel of the retry closes the charge and revokes the authorization of the earlier run while that end is not complete.
- A resume that a stop or a retry overtakes revokes the authorization that it renewed.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `run-cancellation`: the session of the end of a retried run, and the cancel of the retry.
- `work-pause`: a resume that loses after its renewal.

## Impact

`harness/src/execution/run-canceler.ts` and `harness/src/app/work.ts`. No migration, and no public signature changes. A host must accept a second close of a charge and a second revoke of a mandate.
