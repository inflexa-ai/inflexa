# Proposal

## Why

The security review of inflexa#1010 (finding S14) found that `inflexa setup` writes the settings that the boot reads, and that it reads no phase of a live server. A boot that runs during a setup run can read a part of the old settings and a part of the new settings. The wizard writes more settings than the finding names: the engine, the proxy config, the model connection, Postgres, the models, the resources, and the embedder.

## What Changes

- `inflexa setup` takes a marker, the instance lock `setup-run`, before its first write. Then it reads the phase of a live server. A server in `starting`, a live server that does not answer, or a second live run stops the command with exit code 1.
- The setup gate of the server reads the marker as the new missing step `terminal_setup`, before its first await. Thus a boot that starts during a run ends in `setup_required`, and no boot step runs.
- A watch of the server starts a boot attempt when the run ends, also after a kill of the run.
- The run removes its marker at each exit. On SIGINT, it exits with 130 through the exit hook.
- The server state gives `setupBusy` in each phase except `ready`: true while an engine selection or a Postgres job of the server runs. The run stops on it. The engine selection and the Postgres job read the marker again just before their write.
- `API_VERSION` goes to 7, because `SetupStepId` has a new member and the server state has `setupBusy`.
- The 503 message names the run. The TUI offers a boot again for `terminal_setup`.

## Capabilities

### New Capabilities

### Modified Capabilities
- `server-setup`: the gate has the step `terminal_setup`, and a setup run and a boot do not overlap.

## Impact

- `cli/src/lib/lock.ts`: the key `SETUP_RUN_LOCK_KEY`.
- `cli/src/server/setup.ts`: the gate step, `setupRun`, and `watchSetupRun`. `cli/src/server/serve.ts` starts the watch.
- `cli/src/client/server.ts`: `claimSetupRun`. `cli/src/cli/index.ts`: the `setup` action holds the marker.
- `cli/src/api/setup.ts`, `cli/src/api/server.ts`: the step, `setupBusy`, and the API version. `cli/src/server/routes/server.ts` gives `setupBusy`.
- `cli/src/modules/infra/setup.ts`: `selectEngine` reads a refusal just before its write.
- `cli/src/server/http.ts`, `cli/src/tui/app.tsx`: the text of the step.
- A GUI that reads `missing` must write a text for `terminal_setup`. A GUI can read `setupBusy`. No dependency.
