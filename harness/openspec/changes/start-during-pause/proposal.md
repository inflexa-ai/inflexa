## Why

A pause for a person suspends the run credential, which serves each workflow of the run. The other workflows of the run go on, and new work starts: a step whose dependencies ended, and a turn of the run agent that an event wakes. This work reads the project view of the host first, in a recorded step. The host refuses the suspended credential, and the read throws. A refused view at the dispatch of a step fails the whole run, a refused view in a step fails the step, and a refused view in the run agent fails the run. Thus one step that waits for a person can end its run, with no restart.

## What Changes

- The first read of the project view of a run, of a step, and of the run agent waits when the host refuses the credential while a pause of the run holds it suspended. After the resume, the read runs again.
- The wait is inside the recorded step. It writes no pause of its own, thus a person sees and resumes one pause.
- A refusal with no suspended credential fails the work as today.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `work-pause`: a new requirement for work that starts while a pause holds the run credential suspended.

## Impact

- `src/workflows/pause.ts`: the retry of `buildPausing` becomes a function that the reads use too.
- `src/workflows/execute-analysis.ts`, `src/workflows/sandbox-step.ts`, `src/agents/run-agent-turn.ts`: the three reads.
- `src/workspace/project-map.ts`: the seed of a step renders the map from the view that it read. A chat turn keeps `readProjectMap`.
- A host must reject `ResolveProjectView` with `CredentialRefused` when it refuses its credential, the same as a catalog read. No migration and no new method of a port.
