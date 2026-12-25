## ADDED Requirements

### Requirement: A run removes the container that its fallback starts

The end of the test process MUST remove the container that its container fallback
started, and the anonymous volume, with no help from ryuk or from a hook in the
process. The removal MUST be armed before the container starts, MUST use the
Docker of testcontainers, and MUST have no time limit. An error of Docker MUST go
to the output of the run.

#### Scenario: The run ends

- **WHEN** `bun test` runs a database test file with `CORTEX_TEST_PG_URL` unset, and it passes
- **THEN** the container and its anonymous volume are gone, also when ryuk removes nothing

#### Scenario: A failure stops the run

- **WHEN** a test fails under `bun test --bail`
- **THEN** the container and its anonymous volume are gone

#### Scenario: The process gets a kill

- **WHEN** the test process gets SIGKILL
- **THEN** the container and its anonymous volume are gone

#### Scenario: The run goes on

- **WHEN** one test file ended, and a later file of the same process runs
- **THEN** the container still runs

## MODIFIED Requirements

### Requirement: The container fallback starts a container only when ryuk runs

The container fallback MUST refuse to start a container when ryuk does not run.
Ryuk is the second way to remove the container, for a run whose own removal
fails. The guard is `assertContainerWillBeReaped`
(`src/__tests__/setup/require-reaper.ts`), and `startContainer` MUST call it
before it makes a container.

The guard MUST run only when `CORTEX_TEST_PG_URL` is unset. Thus a test file
that starts no container never meets the guard. A unit test is such a file.

The guard MUST have no opt-out. No variable lets the fallback start a container
without a running reaper.

Before the guard starts the reaper, it MUST set
`TESTCONTAINERS_RYUK_PRIVILEGED=true` when that variable is absent from the
environment. On a rootful podman machine, SELinux in the VM blocks the runtime
socket for an unprivileged ryuk, and a privileged ryuk starts. The guard MUST
keep each value that the developer set, the empty value included.

The refusal MUST name the routes that start one container for the whole run. The
refusal MUST also name the variables that let ryuk start on a podman machine:

- `DOCKER_HOST`, for a host where `/var/run/docker.sock` does not reach the
  machine
- `TESTCONTAINERS_RYUK_PRIVILEGED=true`
- `TESTCONTAINERS_DOCKER_SOCKET_OVERRIDE`, for a machine whose runtime socket
  inside the VM is not at `/var/run/docker.sock`, for example a rootless machine

The refusal MUST NOT name a route that starts a container without a reaper.

#### Scenario: Ryuk is disabled

- **WHEN** `TESTCONTAINERS_RYUK_DISABLED=true`, whatever other variable is set
- **THEN** the guard throws, and it reaches no container runtime

#### Scenario: No container runtime is reachable

- **WHEN** `getContainerRuntimeClient()` throws
- **THEN** the guard throws, and the refusal names the cause

#### Scenario: The reaper cannot start

- **WHEN** `getReaper()` throws
- **THEN** the guard throws, no container is made, and the refusal names the podman variables

#### Scenario: Ryuk runs privileged when the developer set nothing

- **WHEN** `TESTCONTAINERS_RYUK_PRIVILEGED` is absent from the environment, and the guard is about to start the reaper
- **THEN** the guard sets `TESTCONTAINERS_RYUK_PRIVILEGED=true` first

#### Scenario: The value of the developer stays

- **WHEN** `TESTCONTAINERS_RYUK_PRIVILEGED` holds a value, the empty value included
- **THEN** the guard keeps that value

#### Scenario: A plain run on a rootful podman machine removes its containers

- **WHEN** `bun test` runs a database test file on a rootful podman machine, and `CORTEX_TEST_PG_URL` and the testcontainers variables are unset
- **THEN** ryuk starts, and after the process exits the container, its anonymous volume, and ryuk are gone

#### Scenario: A unit test never meets the guard

- **WHEN** a test file starts no container
- **THEN** the guard does not run, because `startContainer` is not called
