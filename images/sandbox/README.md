# sandbox

The thin sandbox image: the execution boundary on `ghcr.io/inflexa-ai/runtime`. No
workflow publishes it, and nothing uses it yet. It takes the place of
[`sandbox-base`](../sandbox-base) with inflexa#1026.

The image holds no R, no Python, no Node, no analysis package, and no compiler. The
languages and the packages come from two folders of the host: `/opt/env` with R and
Python, and `/opt/tools` with the command-line tools. The host must mount the two
folders read-only, because no other control protects a mounted folder.

| Part | Source |
| --- | --- |
| The user, `PATH`, `R_LIBS_SITE`, and `inflexa-pkg` | `runtime`, pinned by its digest |
| `sandbox-server`, the provenance hooks, the entrypoint, and the seed script | [`../sandbox-base`](../sandbox-base). Its [README](../sandbox-base/README.md) gives the exec protocol, the firewall, and the workload user |
| `chromium-headless-shell` and `BROWSER_PATH` | The apt snapshot of `runtime`. `kaleido` uses the browser for `fig.write_image()` |

The browser is about 225 MB compressed. All other layers above `runtime` are
about 4 MB.

`/opt/env/bin` is first on `PATH`, and the packages of a project are not trusted.
Thus the entrypoint, which starts as root, takes no command from there.

## Build and check

Run these commands at the root of the repository:

```sh
docker build -f images/sandbox/Dockerfile -t sandbox:local .
images/sandbox/check.py                # the platform of the Docker host
images/sandbox/check.py linux/amd64
```

`check.py` needs Docker and Python 3.10 or later. It builds the image, makes a real
environment from `check/pixi.lock`, and proves the image with it. It also runs
the tests of the server inside the image, the firewall check, and the provenance
corpus. The corpus needs a host of the same architecture, because `strace` cannot
trace a program under emulation. Thus that one check fails there.

## A new runtime image

Change the digest at the first `FROM` of the [Dockerfile](./Dockerfile). Use the
digest of the multi-arch image, not of one platform. The provenance hook then
compiles against the C library of the new image.

## A new version of Go

The stage `server-builder` is also in
[`../sandbox-base/Dockerfile`](../sandbox-base/Dockerfile). Change the digest and the
flags of the build in the two files.
