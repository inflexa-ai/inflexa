## Why

A pause for a person suspends the run credential. After a restart of the host, each workflow of the run replays its body and builds its agent again. The build reads the catalog of the host, and the host refuses the suspended credential. The recorded check of the build says that it passed, thus the replay cannot take the path of a pause, and the workflow fails. As a result, each restart of a host fails each run that waits for a person, for example for a budget. The step that waits fails, and so does each step of the run that ran at the restart.

## What Changes

- A replay whose recorded build passed, and whose build the host refuses now, waits while a pause of its work holds the run credential suspended. After the resume, it builds again and goes on to its recorded wait.
- The wait records no DBOS operation, thus the replay keeps its function ids.
- The rule applies to each workflow of the run that builds an agent: the step that waits, a sibling step with no pause of its own, and the run agent.
- A refusal with no suspended credential fails the work as today.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `work-pause`: the requirement "A pause is a durable wait in the body of its workflow" states what a recovery does when the host refuses the suspended credential.

## Impact

- `src/workflows/pause.ts`: `buildPausing`, and a new function of `WorkPause`.
- `src/state/paused-work.ts`: one read. No migration.
- `src/workflows/sandbox-step.ts`, `src/agents/run-agent-turn.ts`, `src/runtime/assemble.ts`: the callers.
- A host must reject a catalog read under a suspended credential with `CredentialRefused`, the same as for each other refusal of its credential. A host that maps only one status of its server to `CredentialRefused` must add the status of a suspended credential.
