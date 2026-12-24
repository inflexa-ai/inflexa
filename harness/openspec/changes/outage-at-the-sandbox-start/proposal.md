## Why

A service of the host can fail to answer for some time. Work that meets such an outage at a model request, at a build, or at a tool call waits and tries again by itself. Three places do not:

- The label hook gives `transient: true` at the start of a machine, and the lease ends as `refused`. The step then goes on with no sandbox, or it fails.
- The gate `resolveReadVolume` gives `transient: true`, with the same end.
- A nested call of a script meets the outage. The script ends before it gives its file card and its call record, thus the files that it wrote have no card and no provenance. The records of the calls that completed in the same reply are lost too.

## What Changes

- The start of a machine waits in `retrying` with the cause `outage` when the label hook or the read volume gate gives a transient refusal, and the timer asks the host again. No machine starts without the answer. The lease of an index root waits too, because no person is necessary for an outage.
- The stream of the consumer shows each such wait with its state and its true end.
- `run_script` that met an outage gives its card and its call record, and then the work waits.
- The durable step of a call that meets a failure of the host records that failure as its output, with the call record. The loop reads it and pauses, on the first run and on each replay.
- When a reply is cut, the loop folds the call record of each call of the reply that settled.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `sandbox-leases`: a transient refusal pauses the start of the machine on a timer, also for an index root.
- `sandbox-labels`: `labels_refused` carries the transient flag.
- `sandbox-read-volume`: a transient refusal waits.
- `host-hooks`: the two gates of the machine use the transient flag.
- `index-root-data-profile`: an outage at the start of its machine pauses a profile too.
- `work-pause`: the cause `outage` includes the two gates.
- `harness-agent-loop`: the call records of a cut reply fold, and a failure of the host keeps the record of its call.
- `script-tools`: a script that met an outage keeps its card and its record.

## Impact

- `src/sandbox/create-sandbox.ts`, `src/sandbox/sandbox-error.ts`, `src/sandbox/leases.ts`, `src/lib/hooks.ts` (text only).
- `src/loop/tool-adapter.ts`, `src/loop/run-loop.ts`, `src/tools/script/run-script.ts`, `src/tools/define-tool.ts` (text only).
- Contract: the variant `labels_refused` of the exported `SandboxError` gets the necessary field `transient`. An embedder that makes this variant itself must set it. A host that gives `transient: true` from the two gates now gets a wait in place of a refusal. No migration, and no new method of a port.
