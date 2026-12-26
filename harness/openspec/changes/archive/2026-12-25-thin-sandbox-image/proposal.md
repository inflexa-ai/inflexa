## Why

`sandbox-base` holds R, Python, Node, Java, a conda prefix, and an Ubuntu base: 1.1 GB compressed on arm64 and 1.7 GB on amd64. The new package system puts the languages and the packages into one flat environment, `/opt/env`, and gives a barebone Debian image, `ghcr.io/inflexa-ai/runtime`. The sandbox needs only the execution boundary on top of it: the exec server, the provenance hooks, the egress firewall, and a browser for static figures (inflexa#1025).

## What Changes

- A new image definition, `images/sandbox/Dockerfile`, `FROM ghcr.io/inflexa-ai/runtime@sha256:...`. It takes the server, the hooks, the entrypoint, and the seed script from `images/sandbox-base/`, where they are. No file has a copy.
- `images/sandbox/check.py` builds the image and proves it with a real read-only `/opt/env` and `/opt/tools`.
- The shared entrypoint runs its own commands from the system directories of the image only. In the new image `/opt/env/bin` is first on `PATH`, and a package with an `iptables` in it would otherwise turn the firewall off.
- `scripts/sandbox-check-firewall.sh` and `scripts/provenance-bench/run.sh` can take the languages from the volumes of another container. The firewall check also waits for `result`, not for `status`.
- The image catalog spec permits the new folder, and it names the entrypoint that the image has.

Not in this change: a publication, a tag, an SBOM, a change of a workflow, a change of `cli/` or `harness/src/`, and a removal from `sandbox-base`. The line of `images/sandbox` in `.github/dependabot.yml` comes with the switch, because each build of `runtime` would give a pull request for an image that nothing publishes. Nothing uses the new image before inflexa#1026.

## Capabilities

### New Capabilities

- `sandbox-image`: the thin sandbox image on `runtime`: its contents, its environment contract, and its check.

### Modified Capabilities

- `sandbox-server`: the shared entrypoint takes no command from a mounted environment.
- `sandbox-image-catalog`: the folders of `images/` that hold a sandbox image, and the entrypoint of `sandbox-base`.

## Impact

- `images/sandbox/` (new), `images/README.md`
- `images/sandbox-base/sandbox-entrypoint.sh`: shared, thus the next build of `sandbox-base` takes the change. Its behavior is the same there, because the system directories are first on its `PATH` already.
- `scripts/sandbox-check-firewall.sh`, `scripts/provenance-bench/run.sh`
