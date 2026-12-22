## MODIFIED Requirements

### Requirement: Bind mounts replace PVCs

The Docker backend MUST bind-mount host directories into the container per
the shared mount plan (`mount-plan.ts`):

- the analysis workspace tree, a flat read-only mount at the plan's
  `readonlyTreePath`
- the per-step writable artifact root, a nested read-write mount at the
  plan's `writableStepPath`, omitted for a read-only sandbox
- the package store at `/mnt/libs`, read-only, when `libStorePath` is
  configured
- the farm of the analysis at the farm container path, read-only, from
  the resolved farm source

The farm bind MUST come after the store bind in the bind array, thus the
nesting is stable. Mount host-path sources MUST derive from the resolved
workspace root (`resolveWorkspaceRoot(analysisId)`), not from a global
session base. Each mount's read-only flag is set explicitly in the bind
string.

`buildMountPlan` MUST return only the paths both backends share — container
paths and env. The K8s `subPath` strings MUST come from
`buildSessionSubPaths(coords, workspaceSubPath)`, because they are a property
of how one backend addresses a volume, not of the container contract.

#### Scenario: Workspace tree mounted read-only

- **GIVEN** an analysis whose workspace root resolves to `{workspaceRoot}`
- **WHEN** the backend makes the container
- **THEN** `{workspaceRoot}` is bind-mounted at the plan's read-only tree path (`/{analysisId}`) with the `:ro` flag

#### Scenario: Library store bind mount

- **GIVEN** a configured `libStorePath` and a resolved farm
- **WHEN** the backend makes the container
- **THEN** the container has a read-only bind at `/mnt/libs` and a read-only farm bind at the farm container path
- **AND** the sandbox env injects the lib-store path variables from the mount plan
