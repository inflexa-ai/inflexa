# Proposal

## Why

A host can store the files of a finished step and then remove its folder from the disk. The harness reads files through the port of the host, which gives them from either place, but three reads of finished work still open the disk directly. On such a host, a retry builds a step on a dependency whose summary is silently missing, the lineage loses the edge to each output of an earlier run, and a report of an old run has no citation.

## What Changes

- **The summaries of the completed steps come through the port of the host.** A summary that is in no place is an error in the log. The seed of the next step names the dependency, says that it has no summary, and still gives its work folder and its files. The run agent gets the same fact.
- **A read of a file that left the disk keeps its edge in the lineage.** The item of the output gives the hash. A member of a dataset has no item, thus its hash comes from its bytes, through the port.
- **The synthesis of a run comes through the port of the host**, for the pin of a report, the run stream, and the read that a host calls. A read that fails fails the pin, because a pin is made one time.
- The memory takes the synthesis from the run and reads no file.
- **BREAKING for an embedder:**
  - `readRunSynthesis` takes `{ readAccess, session, runId }` in place of `{ workspaceRoot, runId }`, and gives a `Result`: a read that fails is an `err`, and no record is `null`.
  - `CoreRuntime.reportSession.ensureSessionState` takes the session of the caller after the thread id, and refuses a session of another analysis.
  - The draft `run-ended` of `MemoryPort.write` always holds its `synthesis`, and `createPostgresMemory` takes no `resolveWorkspaceRoot`.

## Capabilities

### Modified Capabilities

- `artifact-manifest`: an input that is not on the disk is found through the port before its edge is dropped.
- `exec-provenance-lineage`: the same for a file of another analysis.
- `project-items`: an item records when its content changed.
- `run-retry`: a reused step whose folder left the disk, and a completed step with no summary.
- `run-synthesis-outcome`: the read of the synthesis record takes the read access and a session.
- `report-snapshot`: the pin reads through the port, and a failed read fails the pin.
- `report-session-agent`: the operation that pins takes the session of its caller.
- `memory-module`: the fold takes the synthesis from its caller.
- `host-files`: a single file of the own tree can leave the disk too.

## Impact

- Harness: `execution/run-synthesis.ts`, `execution/reconcile-manifest.ts`, `state/items.ts`, `workflows/execute-analysis.ts`, `agents/run-agent-turn.ts`, `prompts/briefing.ts`, `inbox/run-agent-kinds.ts`, `report-model/pin-snapshot.ts`, `app/report-session-runtime.ts`, `tools/report-authoring/authoring-tools.ts`, `memory/`.
- The local server: its run route reads the synthesis through its read access. It keeps each file on its disk, thus no answer changes.
- A managed host must serve `runs/{runId}/synthesis.json` and `imports/` of the own tree from its storage when the disk does not hold them.
- No migration and no new setting.
