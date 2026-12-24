## Why

A host stores the files of a step at its registration. An outage of that storage fails the step today, and the work of its agent is lost. A person also cannot see which service does not answer, because an outage of the host has the same cause as an outage of the model provider. A file that the host cannot store is only in a log, thus the next agent looks for a file that is not there.

## What Changes

- A transient refusal of `ArtifactRegistry.register` makes the step wait with the timer of an outage, and the step registers again. The agent does not run again.
- **BREAKING:** an outage of the host has the cause `{ kind: "host", reason: <code> }` in the state `retrying`. The cause `outage` is the model provider only. The same holds for a wait in place.
- `GateFailure` and `HostOutage` take an optional `code`.
- The files that the registry does not hold go onto the row of the step, into the briefing of each dependent step, and to the run agent.

## Capabilities

### Modified Capabilities

- `work-pause`, `host-hooks`, `sandbox-leases`, `sandbox-read-volume`: the cause of an outage of the host.
- `artifact-manifest`: the wait of the registration, and the files that are not stored.
- `run-agent`: the submit item of a step with such files.
- `step-execution-tracking`: the column `files_not_stored`.

## Impact

`src/lib/hooks.ts`, `src/catalog/sign-in.ts`, `src/workflows/`, `src/sandbox/leases.ts`, `src/providers/`, `src/execution/`, `src/prompts/briefing.ts`, `src/inbox/run-agent-kinds.ts`, `src/state/step-executions.ts`, and one migration. A host that reads `cause.kind === "outage"` for its own services must read `host` with the state `retrying`. The CLI changes its words for such a wait.
