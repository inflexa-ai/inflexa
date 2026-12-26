## MODIFIED Requirements

### Requirement: sandbox-server is the image entrypoint

The base image SHALL set its entrypoint to the script that prepares the
sandbox and then runs sandbox-server, and SHALL `EXPOSE 8765`, so a
started container runs sandbox-server listening on port 8765 with no extra launch
step. The image SHALL set `/workspace` as the working directory.

#### Scenario: Started container runs sandbox-server

- **GIVEN** a freshly started `sandbox-base` container with an exec token, a record directory that it can write (`EXEC_RECORD_DIR`), and no command override
- **WHEN** the container reaches running state
- **THEN** sandbox-server is the running process listening on port 8765

#### Scenario: Workspace is the default working directory

- **GIVEN** a running sandbox container
- **WHEN** `pwd` is executed without changing directory
- **THEN** output is `/workspace`

### Requirement: Single base image Dockerfile location

The base image Dockerfile MUST be at `images/sandbox-base/Dockerfile`. The
folders of `images/` that hold a sandbox image or its packages MUST be
`sandbox-base/`, `sandbox-provisioner/`, `package-store/` (the manifest, the
per-arch locks, and the warm scripts), and `sandbox/` (the thin image of the
`sandbox-image` capability, which no host uses yet). A variant-image directory
MUST NOT exist.

#### Scenario: Dockerfile locations

- **GIVEN** the `images/` directory
- **WHEN** listing its subdirectories
- **THEN** it contains `sandbox-base/`, `sandbox-provisioner/`, and `sandbox/`, each with a `Dockerfile`, and `package-store/` with the manifest
