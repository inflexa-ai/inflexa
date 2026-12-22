# Proposal

## Why

Some entities of the harness need two guarantees: their changes occur one at a time, and their state lasts. The code writes both by hand, and the hand-written locks had concurrency defects. A sandbox lease is such an entity. Today one workflow lives as long as the lease and wakes each 60 s, thus an idle lease adds checkpoints for days, and an upgrade strands it. DBOS durable objects give the two guarantees. This change adds the one way to use them, and moves the sandbox lease to it.

## What Changes

- **The mailbox.** One module registers each durable object with its partitioned queue. A caller reaches a method only through the queue, thus the methods of one object run one at a time. A lint rule refuses a direct reference to an object elsewhere.
- **The sandbox lease is a durable object** with the methods `start`, `release`, and `tick`. Each one is a short workflow. No workflow lives as long as a lease, and an idle lease writes nothing.
- **The object guards the row, and the row holds the lease.** The object has no state of its own.
- **One sweep** each minute replaces the tick of each lease and the reconciler of each 5 minutes. It starts a method only for a lease that has work.
- **The backend is the truth about the machines.** The sweep compares the list of the backend with the rows. `hasLiveSandbox` answers from the same two sources whether a sandbox of an analysis still lives. A host asks it before it deletes the folder of a step.
- **A released lease has no row** after its last machine is gone. A purge of an analysis marks its leases released, and the sweep removes their machines and then their rows.
- **No exec token goes into the system database.** A method gives no machine to its caller. The caller reads it from the lease table.
- **BREAKING** `SandboxLeases` loses `acquire` and `exec` by key (a binding has them) and gets `hasLiveSandbox`. The columns of `cortex_sandbox_leases` change. `SandboxSpec.ownerWorkflowId` and `ManagedSandbox.ownerWorkflowId` are `leaseId`. The metric of the lease workflows goes.

## Capabilities

### New Capabilities
- `durable-objects`: when to use an object, the mailbox, and the life of the state of an object.

### Modified Capabilities
- `sandbox-leases`: the lease is an object, the sweep, the machines of the backend, the end of a row.
- `analysis-purge`: the methods of the leases of an analysis, and the lease rows that the sweep removes.
- `work-pause`: the method that waits at the label gate of a lease.
- `data-profile-init`, `docker-sandbox-provider`, `harness-sandbox-exec`, `sandbox-labels`, `sandbox-server`: the name of the owner of a machine.

## Impact

- Code: `harness/src/runtime/mailbox.ts` (new), `harness/src/sandbox/` (`leases.ts`, `reconciler.ts`), `harness/src/state/sandbox-leases.ts` with one migration, `harness/src/state/purge-analysis.ts`, `harness/src/runtime/assemble.ts`, `harness/oxlint.config.ts`.
- Hosts: a test fake of `SandboxLeases` changes with the type.
- The release has a downtime and ends the workflows of the earlier release. No code serves a lease workflow of the earlier release.
