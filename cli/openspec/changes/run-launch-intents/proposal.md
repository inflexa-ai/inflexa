# Proposal

## Why

The harness change `run-launch-intents` makes the start of a plan run durable: the run launcher keeps a launch intent for a launch that names its dispatch token. The plan replay of the CLI (`inflexa run --plan`) reserves its run with no token, thus its launch keeps no intent. The crash-recovery suite still lists the launch window as a known divergence.

## What Changes

- The plan replay reserves its run with a dispatch token, and the authorization, the workflow input, and the launch carry it, the same as the launch of the harness.
- When the workflow start fails, the replay fails the run under its token first, and then it revokes the session. A run whose workflow exists stays.
- The launch-window trial of the crash-recovery suite stops the process between the stored intent and the workflow start, and it must recover with no divergence. The list of known divergences is empty.

## Capabilities

### New Capabilities

### Modified Capabilities
- `analysis-run-launch`: a run that a hard stop interrupts before its workflow start resumes at the next boot.
- `sigkill-crash-recovery-verification`: the launch-window trial must resume and match the baseline.

## Impact

- `src/modules/harness/dev/run.ts` and `scripts/crash_recovery/`. No new dependency, no command change, and no SQLite change.
