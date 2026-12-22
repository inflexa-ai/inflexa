# Spec Delta

## MODIFIED Requirements

### Requirement: Container creation is idempotent on a recovery re-run

`createSandbox` MUST be idempotent on the keyed `sandboxId` that the lease gives (see the
harness-sandbox-exec spec). When `createContainer` fails for any reason, the backend MUST inspect
the container under the keyed name. It MUST NOT match a conflict status of one engine. Docker
answers a name collision with HTTP 409, and the compat API of podman answers 500.

If a container stands under the name, the owner guard applies. The backend MUST adopt or replace
that container only when its `cortex/owner-workflow-id` label equals `spec.leaseId`, the
id of the lease:

- The backend adopts a running owned container as it is.
- The backend removes a stopped owned container, and it makes the container again.
- The backend refuses a container of a different lease with a `name_conflict` error.

If no container stands under the name, the failure was not a name collision. Then the backend MUST
return the original error of `createContainer`, and never the failure of its inspect. The
harness-sandbox-exec spec owns the decision and its reason.

#### Scenario: Running container adopted on recovery re-run

- **GIVEN** a failed `createContainer` call, and a container under the name that runs with the same `cortex/owner-workflow-id`
- **WHEN** `createSandbox` reconciles it
- **THEN** the backend adopts the container as it is, and it verifies the health again

#### Scenario: Foreign owner is refused

- **GIVEN** a failed `createContainer` call, and a container under the name with a different `cortex/owner-workflow-id`
- **WHEN** `createSandbox` reconciles it
- **THEN** it returns a `name_conflict` error, and it does not adopt or remove the container

#### Scenario: Adoption works on an engine that answers name conflicts with 500

- **GIVEN** an engine that refuses a duplicate name with HTTP 500, and a running container of this lease under the keyed name
- **WHEN** `createSandbox` runs again after a recovery
- **THEN** the backend adopts the container, as it does after a Docker 409

#### Scenario: A non-conflict create failure is returned unchanged

- **GIVEN** a `createContainer` call that fails while no container stands under the keyed name
- **WHEN** `createSandbox` inspects the name and finds nothing
- **THEN** it returns the original `container_create_failed` error, not the 404 of the inspect

### Requirement: Managed containers are listed for the reconciler

Each container that the Docker backend makes MUST carry the host labels, the harness labels, and the label `cortex/owner-workflow-id={leaseId}` (see the sandbox-labels spec). `listManagedSandboxes` MUST list the containers with `app.kubernetes.io/managed-by=cortex`. It MUST give the `sandboxId`, the `leaseId`, and the creation time of each. Thus the reconciler maps a machine to its lease.

#### Scenario: Managed containers are enumerable for the reconciler

- **GIVEN** two running sandbox containers labeled `app.kubernetes.io/managed-by=cortex`
- **WHEN** `listManagedSandboxes()` is called
- **THEN** it returns both, each carrying its `sandboxId` and `leaseId` label values

#### Scenario: A container carries the host labels and the analysis id

- **GIVEN** a label hook that gives `{ "example.com/tenant": "acme" }` and a session for the analysis `an-1`
- **WHEN** the Docker backend makes the container
- **THEN** the container carries `example.com/tenant=acme` and `cortex/analysis-id=an-1`
- **AND** `listManagedSandboxes()` returns the container, because it carries `app.kubernetes.io/managed-by=cortex`

#### Scenario: The reconciler removes a machine whose lease ended

- **GIVEN** a managed sandbox whose `cortex/owner-workflow-id` names a released lease
- **WHEN** the reconciler runs
- **THEN** it calls `teardownById(sandboxId)`, and it changes no row of `cortex_step_executions`
