# Spec Delta

## RENAMED Requirements

- FROM: `### Requirement: SandboxClient exposes seven backend-selected operations`
- TO: `### Requirement: SandboxClient exposes the backend-selected operations`

## MODIFIED Requirements

### Requirement: SandboxClient exposes the backend-selected operations

The harness MUST expose a `SandboxClient` type with exactly these
operations: `createSandbox(session, spec, identity) → ResultAsync<SandboxRef, SandboxError>`,
`exec(ref, request, emit, deadline) → ExecResult`, `isAlive(ref) → SandboxLiveness`,
`isAliveById(sandboxId) → SandboxLiveness`, `teardown(ref) → void`,
`teardownById(sandboxId) → void`, `waitUntilGone(sandboxId) → void`, and `listManagedSandboxes() → ManagedSandbox[]`.
A `createSandboxClient()` factory MUST select the Docker (dev) or K8s (prod)
implementation from the `SANDBOX_BACKEND` value. The client MUST be injected at
the composition root as a construction-time dependency. A caller MUST NOT import
a backend implementation directly, and the client type MUST NOT leak a
backend-specific type.

Only the sandbox module calls the client (see the sandbox-leases spec). A consumer of a sandbox
MUST NOT call the client. It holds a lease, and the module calls the client for it.

`createSandbox` MUST take the `SpawnSession` of the work, a `RunSession` whose
`runFrame.stepId` is present. Thus a spawn without a session does not compile. The client MUST
read the analysis id from `session.scope.analysisId`, the run id from `session.runFrame.runId`,
and the step id from `session.runFrame.stepId`.

`SandboxSpec` holds the other fields of the
spawn: `leaseId`, `image`, `extraEnv`, `resources`, `readOnly`, and `writableTail`.
`leaseId` is the id of the lease that starts the machine.
`SandboxSpec` carries no label, because the client gets the host labels from its
label hook (see the sandbox-labels spec). `SandboxSpec` carries no exec id.

`createSandbox` MUST give each `SandboxError` as an `err` value, and it MUST NOT throw it. Thus
the caller reads a refusal that asks for a suspension with no `catch`. A caller that must fail
its DBOS step throws the error through `unwrapOrThrow`.

#### Scenario: A failed spawn is a value

- **GIVEN** a spawn that the backend refuses
- **WHEN** a caller runs `createSandbox(session, spec, identity)`
- **THEN** the result is an `err` that carries the `SandboxError` variant
- **AND** the client throws nothing

#### Scenario: Docker backend selected in dev

- **GIVEN** `SANDBOX_BACKEND=docker`
- **WHEN** `createSandboxClient()` is called
- **THEN** the returned client is the Docker implementation
- **AND** `createSandbox` launches a `sandbox-base` container with its exec port published to `127.0.0.1` only

#### Scenario: K8s backend selected in prod

- **GIVEN** `SANDBOX_BACKEND=k8s`
- **WHEN** `createSandboxClient()` is called
- **THEN** the returned client is the K8s implementation
- **AND** `createSandbox` makes a K8s Job whose pod runs `sandbox-base`

#### Scenario: Interface surface is the listed operations

- **WHEN** a consumer imports `SandboxClient`
- **THEN** the type exposes exactly `createSandbox`, `exec`, `isAlive`, `isAliveById`, `teardown`, `teardownById`, `waitUntilGone`, and `listManagedSandboxes`
- **AND** it does not leak a backend-specific type (Docker `Container`, K8s `Pod`)

#### Scenario: A spawn takes its ids from the session

- **GIVEN** a `SpawnSession` for the analysis `an-1`, the run `run-1`, and the step `step-a`
- **WHEN** a caller runs `createSandbox(session, spec, identity)`
- **THEN** the sandbox holds the work directory of the step `step-a` of `an-1` and `run-1` as its writable mount
- **AND** the sandbox records `spec.leaseId` as its lease

#### Scenario: A session with no step id does not compile

- **GIVEN** a `RunSession` whose `runFrame` has no `stepId`
- **WHEN** a caller gives that session to `createSandbox`
- **THEN** the typecheck fails

### Requirement: The exec stops when its workflow is canceled

A DBOS step does not see a cancel of its workflow. Thus the exec MUST read the
status of its workflow during the poll loop, at most one time in each 10 s. When
the status is `CANCELLED`, the exec MUST throw `DBOSWorkflowCancelledError`. The
command in the sandbox continues until the lease of the consumer ends, because
sandbox-server has no kill route. The lease ends when the sweep finds
its owner terminal (see the sandbox-leases spec).

#### Scenario: A cancel stops the poll loop

- **GIVEN** an exec that polls a command that runs
- **WHEN** its workflow is canceled
- **THEN** the next status read finds `CANCELLED`, and the exec throws `DBOSWorkflowCancelledError`
- **AND** the exec sends no more polls

#### Scenario: The lease removes the machine of a canceled exec

- **GIVEN** an exec whose workflow was canceled while its command runs
- **WHEN** the sweep finds the owner terminal
- **THEN** the lease removes the machine, and the command stops with it

### Requirement: The sandbox spawn is idempotent on a keyed identity

The lease MUST spawn each machine in a DBOS step, under a `SandboxIdentity` `{ sandboxId }` that comes from a key. The key is the workflow id of the `start` method that spawns the machine, and the name has the form `sbx-{run8}-{hash12}`. The step MUST write the name into the row of the lease before the spawn. It MUST wait for `/health` and record the `SandboxRef` `{ sandboxId, host, port, backend }` in the row. A rerun MUST adopt a machine that exists already. The machine gets no secret.

#### Scenario: The same key gives the same name

- **GIVEN** a `start` method of the lease `an-1:run-1-2`
- **WHEN** its spawn step runs two times
- **THEN** each run gives the same `sandboxId`, and no step mints a name before the spawn

#### Scenario: Recovery adopts an already-spawned machine

- **GIVEN** a process restart between the backend spawn and the checkpoint of the spawn step
- **WHEN** the spawn step runs again on recovery and the backend reports that the machine exists
- **THEN** it adopts that machine under the same name
- **AND** it does not make a second machine

#### Scenario: A new machine of the lease gets a new name

- **GIVEN** a lease whose machine went away
- **WHEN** a second `start` method spawns a machine
- **THEN** the new machine has a `sandboxId` that differs from the first

## ADDED Requirements

### Requirement: A teardown is a request, and a wait gives its end

`teardownById` and `teardown` MUST ask the backend to remove the machine, and they MUST give each failure of that request.
A machine that is gone already, and a machine that another removal ends, MUST count as a success. `waitUntilGone` MUST end
when the backend has no machine of the id. It MUST fail when the backend cannot answer, or when the machine does not end
within one minute.

#### Scenario: The container is gone already

- **GIVEN** a Docker engine that answers the removal with 404
- **WHEN** a caller tears the machine down and waits for its end
- **THEN** both calls succeed

#### Scenario: Another removal of the container runs

- **GIVEN** a Docker engine that answers the removal with 409, and a container that ends a little later
- **WHEN** a caller tears the machine down and waits for its end
- **THEN** the teardown succeeds, and the wait succeeds only after the container is gone

#### Scenario: The engine cannot remove the container

- **GIVEN** a Docker engine that answers the removal with 500
- **WHEN** a caller tears the machine down
- **THEN** the teardown fails

#### Scenario: A pod that does not end

- **GIVEN** a Kubernetes Job that stays for longer than one minute after its deletion
- **WHEN** a caller waits for its end
- **THEN** the wait fails
