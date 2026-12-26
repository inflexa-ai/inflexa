# sandbox-image Specification

## Purpose
Defines the thin sandbox image, `images/sandbox/`: the execution boundary (the exec server, the provenance hooks, the egress firewall, and a headless browser) on `ghcr.io/inflexa-ai/runtime`. R, Python, and the tools come from `/opt/env` and `/opt/tools`, which the host mounts read-only. No host uses the image yet: every sandbox runs `sandbox-base` (`sandbox-image-catalog`).

## Requirements

### Requirement: The image is a thin layer on runtime

The Dockerfile of the thin sandbox image SHALL be at `images/sandbox/Dockerfile`. Its base SHALL be `ghcr.io/inflexa-ai/runtime`, pinned by the digest of the multi-arch image, in one place. The image SHALL add only the exec server, the provenance hooks, the entrypoint with its seed script, the packet filter of the firewall, the headless browser, and the folder `/workspace`. All added content except the browser SHALL be at most 15 MB compressed. The image SHALL NOT hold a compiler, R, Python, Node, Java, or an analysis package. The Perl of Debian comes with `runtime`, and no contract gives it to a command.

#### Scenario: No compiler and no runtime of an analysis

- **WHEN** root searches the file system of the image, with no environment mounted
- **THEN** no compiler, no `make`, no R, no Python, no Node, and no Java is there

#### Scenario: The size of the thin part

- **WHEN** the compressed size of each added layer except the browser is summed
- **THEN** the sum is at most 15 MB

### Requirement: The files of the execution boundary have one source

The thin image and `sandbox-base` SHALL build the exec server, the hooks, the entrypoint, and the seed script from the same files of the repository. The native hook SHALL be compiled against the C library of the `runtime` digest that the image uses.

#### Scenario: The hook loads in the image

- **WHEN** a command runs through the exec server
- **THEN** the native hook loads into it with no loader error

### Requirement: The image keeps the environment contract of runtime

The image SHALL keep the `PATH`, `R_LIBS_SITE`, `HOME`, and `NUMBA_CPU_NAME` of `runtime`, with `/opt/env/bin` first and `/opt/tools/bin` last, and SHALL NOT set `LD_LIBRARY_PATH` or `PYTHONPATH`. It SHALL set `BROWSER_PATH` to its browser. The default user SHALL be `1000:1000`, and that user SHALL own `/workspace`, the working directory. The folders `/opt/env` and `/opt/tools` of the image SHALL belong to root. The host that mounts an environment SHALL mount it read-only, because the owner of a mounted folder can be the workload user.

#### Scenario: The environment of a mounted prefix runs

- **GIVEN** `/opt/env` and `/opt/tools` mounted read-only
- **WHEN** a command runs R, Python, and a command-line tool of `/opt/tools`
- **THEN** each one runs from its prefix and ends with exit code 0

#### Scenario: The workload cannot write the environment

- **WHEN** a command writes a file into `/opt/env` or `/opt/tools`, with a read-only mount there and with no mount
- **THEN** the write fails

#### Scenario: A static figure renders with no network

- **GIVEN** the egress firewall is on
- **WHEN** a command calls `fig.write_image()` of plotly for a PNG
- **THEN** the file is a PNG image

### Requirement: The execution boundary holds on the thin image

The exec server, the exec token, the egress firewall, the drop of the privileges, and the provenance capture SHALL behave on the thin image as they do on `sandbox-base`.

#### Scenario: The tests of the exec server

- **WHEN** the tests of the exec server run inside the image as uid 1000
- **THEN** each test passes

#### Scenario: The checks of the firewall

- **WHEN** the end-to-end checks of the firewall run against the image
- **THEN** each check passes

#### Scenario: Each provenance layer reports

- **WHEN** the provenance corpus runs against the image
- **THEN** each layer (native hook, Python, R, inotify) reports at least the operations that it reports on `sandbox-base`

### Requirement: One command proves the image

`images/sandbox/check.py` SHALL build the image, make a real environment from a lockfile of the repository, and prove each requirement of this capability, on a host of amd64 and on a host of arm64. It SHALL end with a failure when a check fails. It SHALL leave no container and no volume.

#### Scenario: A failed check

- **WHEN** one check fails
- **THEN** the command names the check, and its exit code is not 0
