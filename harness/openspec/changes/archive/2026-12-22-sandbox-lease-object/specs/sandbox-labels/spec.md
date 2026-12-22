# Spec Delta

## MODIFIED Requirements

### Requirement: The sandbox client resolves the host labels at each spawn

`CreateSandboxClientConfig` MUST take an optional hook `resolveSandboxLabels`, of the type
`(session: RunSession) => ResultAsync<SandboxLabels, GateFailure>`. `SandboxLabels` is
`Readonly<Record<string, string>>`. The hook is a gate, as the host-hooks spec defines it.
If the hook is absent, the sandbox MUST carry no host labels.

The client MUST call the hook in `createSandbox`, with the session of that call. The client
MUST call the hook before it makes the step tree and before it calls a backend. The harness
calls the hook at no other place. Thus each spawn path gets the host labels on both backends,
and no spawn path has label code of its own.

If the hook gives an `err`, the client MUST refuse the spawn with the `SandboxError` variant
`labels_refused`. The variant MUST carry the reason and the suspend flag of the `GateFailure`.
The client MUST NOT make the step tree, and it MUST NOT call a backend. `createSandbox` MUST
give the refusal as an `err` value, the same as each other `SandboxError` of the client seam.

The lease is the only caller of `createSandbox` (see the sandbox-leases spec). If the
suspend flag is true, the start of the machine pauses under the work of the consumer (see the
work-pause spec).

#### Scenario: A spawn path with no label code gets the host labels

- **GIVEN** a sandbox client whose hook gives `{ "example.com/tenant": "acme" }`
- **WHEN** the lease of a step spawns its machine
- **THEN** the sandbox carries the label `example.com/tenant=acme`

#### Scenario: The hook gets the session of the spawn

- **GIVEN** a `SpawnSession` for the analysis `an-1`, the run `run-1`, and the step `step-a`
- **WHEN** a caller runs `createSandbox(session, spec, identity)`
- **THEN** the client calls `resolveSandboxLabels` with that session
- **AND** the client calls the hook before it makes the step tree

#### Scenario: An absent hook stamps no host label

- **GIVEN** a sandbox client with no `resolveSandboxLabels`
- **WHEN** the client makes a sandbox
- **THEN** the sandbox carries the harness labels and no host label

#### Scenario: A refused spawn makes no machine

- **GIVEN** a hook that gives `err({ reason: "no_funds", suspend: true })`
- **WHEN** a caller runs `createSandbox(session, spec, identity)`
- **THEN** `createSandbox` gives an `err` whose variant is `labels_refused`
- **AND** the variant carries the reason `no_funds` and the suspend flag `true`
- **AND** the client makes no step tree and calls no backend

#### Scenario: A refusal with the suspend flag pauses the start of the machine

- **GIVEN** a hook that gives `err({ reason: "no_funds", suspend: true })` for the spawn of a lease of a run step
- **WHEN** the lease spawns the machine
- **THEN** the `start` method of the lease waits under the run, and no machine starts

### Requirement: Each sandbox carries the harness label set on both backends

Each sandbox MUST carry the harness labels in this table, on the Docker backend and on the K8s
backend:

| Key | Value |
|-|-|
| `app.kubernetes.io/managed-by` | `cortex` |
| `role` | `sandbox` |
| `cortex/sandbox-id` | the sandbox id |
| `cortex/analysis-id` | `session.scope.analysisId` |
| `cortex/run-id` | `session.runFrame.runId` |
| `cortex/step-id` | `session.runFrame.stepId` |

On Docker, the container MUST carry the labels. On K8s, the Job metadata and the pod template
metadata MUST both carry the labels. A cost reconciler of a host reads the labels of a pod. Thus
a label on the Job only is not visible to that reconciler.

The lease id (`spec.leaseId`) MUST be the label `cortex/owner-workflow-id` on
Docker. On K8s, the lease id MUST be the Job annotation `cortex/owner-workflow-id`. The
lease is the one that starts the machine. A
lease id can be longer than 63 characters, and it can hold `:`. Thus it is not a valid
K8s label value, but an annotation holds it with no change.

#### Scenario: A Docker container carries the label set

- **GIVEN** a `SpawnSession` for the analysis `an-1`, the run `run-1`, and the step `step-a`, and the sandbox id `sbx-run1-0a1b2c3d4e5f`
- **WHEN** the Docker backend makes the container
- **THEN** the container carries `app.kubernetes.io/managed-by=cortex`, `role=sandbox`, `cortex/sandbox-id=sbx-run1-0a1b2c3d4e5f`, `cortex/analysis-id=an-1`, `cortex/run-id=run-1`, and `cortex/step-id=step-a`
- **AND** the container carries the label `cortex/owner-workflow-id` with the value of `spec.leaseId`

#### Scenario: A K8s Job and its pod template carry the same label set

- **GIVEN** a `SpawnSession` for the analysis `an-1`, the run `run-1`, and the step `step-a`, on the K8s backend
- **WHEN** the K8s backend makes the Job
- **THEN** the Job metadata and the pod template metadata each carry the six harness labels
- **AND** the Job annotation `cortex/owner-workflow-id` holds `spec.leaseId` with no change
