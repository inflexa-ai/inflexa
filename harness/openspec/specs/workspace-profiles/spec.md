## Purpose

Defines the per-step workspace construction in the harness — the mount strategy (nested RO analysis tree + RW step root), the central `WorkspaceFilesystem` seam, and the vector-index discipline (the workflow body is the sole writer; sandbox agents do not call any index tool).

## Requirements

### Requirement: Mount plan uses nested RO/RW

`buildMountPlan(coords, stores)` SHALL be the backend-agnostic source of truth for the container-side paths: a read-only mount of the full analysis tree at `/{analysisId}` and a read-write mount for the step at `/{analysisId}/runs/{runId}/{stepId}` (absent when `readOnly`). Nested mounts resolve most-specific-path-wins on both backends.

Each backend reconciles the resolved workspace root against those container paths: the Docker client binds the root directly (`{hostRoot}:/{analysisId}:ro` + `{hostRoot}/runs/{runId}/{stepId}:…:rw`), and the K8s client addresses it as a `subPath` into the session PVC via `buildSessionSubPaths(coords, workspaceSubPath)`, where `workspaceSubPath` is the resolved root taken relative to the PVC root. Both derive from the same `resolveWorkspaceRoot` seam the harness pre-creates the step tree under.

#### Scenario: Mount plan has nested RO/RW paths

- **WHEN** `buildMountPlan({ analysisId, runId, stepId }, stores)` is called
- **THEN** `readonlyTreePath` is `/{analysisId}` and `writableStepPath` is `/{analysisId}/runs/{runId}/{stepId}`

#### Scenario: K8s subPaths follow the resolved root

- **WHEN** `buildSessionSubPaths({ runId, stepId }, workspaceSubPath)` is called
- **THEN** `ro` is `workspaceSubPath` and `rw` is `{workspaceSubPath}/runs/{runId}/{stepId}`, mapping onto the same container paths with the same read-only flags

### Requirement: Sandbox factory selects backend

`createSandboxClient(config)` (`harness/sandbox/create-sandbox.ts`) SHALL read `SANDBOX_BACKEND` from env config and wire either `createK8sSandboxOps` or `createDockerSandboxOps`. The factory is the sole place where the backend decision is made.

#### Scenario: Docker backend selected

- **GIVEN** `SANDBOX_BACKEND=docker`
- **WHEN** `createSandboxClient(...)` is invoked
- **THEN** it wires `createDockerSandboxOps` with bind mounts derived from the `resolveWorkspaceRoot` seam

#### Scenario: K8s backend selected

- **GIVEN** `SANDBOX_BACKEND=k8s`
- **WHEN** `createSandboxClient(...)` is invoked
- **THEN** it wires `createK8sSandboxOps` with PVC mounts derived from the configured PVC names
