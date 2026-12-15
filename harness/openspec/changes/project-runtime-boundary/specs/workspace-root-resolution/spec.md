# Spec Delta

## MODIFIED Requirements

### Requirement: Container-side paths are independent of the resolved root

Sandbox containers of an analysis scope SHALL continue to mount the analysis tree at `/{resourceId}` (read-only) with the step's writable root nested at `/{resourceId}/runs/{runId}/{stepId}/work` (read-write), regardless of where the resolver placed the tree on the host. A sandbox of a source scope SHALL mount the tree of the profile of its source at `/{sourceId}` (read-only), with its declared tail read-write, and SHALL mount no analysis tree. The host root of a source scope SHALL come from the project part of the view, never from the resolver, because the resolver gives one root for each analysis. Host↔container path mapping SHALL be `containerPath = "/" + resourceId + "/" + relative(workspaceRoot, hostPath)` and its inverse — the shared formula in `workspace/paths.ts` (`toSandboxPath` and the resolve direction).

#### Scenario: Host location does not leak into the container

- **GIVEN** resource `A` whose root resolves to `/home/u/proj/.inflexa/analyses/slug-a`
- **WHEN** a sandbox for step `s1` of run `r1` is created
- **THEN** the container sees `/A` (RO) and `/A/runs/r1/s1/work` (RW), and a file written to `/A/runs/r1/s1/work/x.csv` lands at `/home/u/proj/.inflexa/analyses/slug-a/runs/r1/s1/work/x.csv` on the host

#### Scenario: A moved analysis keeps its container paths

- **GIVEN** analysis `A` whose root the embedder moved from `{base}/A` to `{base}/P/analyses/A`
- **WHEN** a sandbox for step `s1` of run `r1` is created
- **THEN** the container sees `/A` (RO) and `/A/runs/r1/s1/work` (RW), the same as before the move

#### Scenario: A source-scope sandbox has no analysis tree

- **WHEN** the harness creates the sandbox of the profile of the source `src1`
- **THEN** the container sees `/src1` from the tree of the profile of `src1`, `/project/src1`, and no analysis tree
