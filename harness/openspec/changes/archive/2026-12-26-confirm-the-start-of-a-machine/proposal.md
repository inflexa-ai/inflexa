# Proposal

## Why

A host can learn that a machine cannot start only after the start began, for example while a driver of the host makes the read volume. The start of a machine ends today only when the machine runs, when it fails, or after 5 minutes, and then with no reason of the host. A person waits for that time and does not learn what to repair.

## What Changes

- The sandbox part of the runtime takes an optional gate `confirmStart`. The harness asks it each 2 seconds while a machine starts on Kubernetes. A failure removes the machine, and the start ends as at a refusal of `resolveReadVolume`: with the reason of the host, with a pause, or with a wait for the end of an outage.
- A start never takes over a machine that is being deleted. An outage starts a machine again with the same name, and the earlier one can still go.
- **BREAKING** for a reader of `SandboxError`: the variant `labels_refused` is `start_refused`, because two gates give it.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `sandbox-read-volume`: the gate for a machine that starts.
- `sandbox-leases`: what a refusal of that gate does.
- `sandbox-labels`: the name of the variant.
- `host-hooks`: the gate in the table.

## Impact

`harness/src/sandbox/` (`types.ts`, `leases.ts`, `k8s-client.ts`, `create-sandbox.ts`, `sandbox-error.ts`), `harness/src/lib/hooks.ts`, `harness/src/runtime/assemble.ts`. The local app wires no such gate, and it does not change.
