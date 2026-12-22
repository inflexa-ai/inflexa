# Proposal

## Why

A host can keep the files of a project in its own store and show them through a volume driver, for example a CSI driver with one volume for each pod. The harness mounts the read-only trees of a machine only from the claim of the session volume. Thus such a host must first copy each file to the session volume. A host also cannot ask if a machine of an index root still lives, because `hasLiveSandbox` takes only an analysis.

## What Changes

- An optional gate `resolveReadVolume` on the sandbox part of `assembleCoreRuntime`. It gives one volume of the host for one machine, the mounts from it, and the local folders that lie over them. The mounts take the place of the index roots and the siblings. Only the Kubernetes backend can mount such a volume, and the Docker backend refuses it.
- The writable folder of the step stays on top of the volume.
- `hasLiveSandbox` takes `{ analysisId }` or `{ indexRootId }`, each with an optional `leaseKey`. A call with an analysis stays as it is.

## Capabilities

### New Capabilities
- `sandbox-read-volume`: the volume of the host for the read-only trees of a machine.

### Modified Capabilities
- `sandbox-leases`: the answer for an index root, and the refusal of the new gate.
- `host-hooks`: the kind of the new gate.
- `exec-provenance-lineage`: the watched roots of a machine with a read volume.
- `project-read-view`: a machine with a read volume takes the project files and the siblings from it.

## Impact

- Code: `harness/src/sandbox/` (`types.ts`, `mount-plan.ts`, `k8s-client.ts`, `docker-client.ts`, `leases.ts`, `lease-names.ts`), `harness/src/state/sandbox-leases.ts`, `harness/src/lib/hooks.ts`, `harness/src/runtime/assemble.ts`, `harness/src/index.ts`.
- The change is additive for an embedder. Without the hook, a pod spec is the same as before.
