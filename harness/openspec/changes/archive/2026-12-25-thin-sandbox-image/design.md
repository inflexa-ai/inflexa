## Context

Each fact below comes from a probe image on arm64 (2026-12-25).

- `runtime` is Debian trixie with glibc 2.41, the user 1000, `/opt/env` and `/opt/tools` as empty folders, `inflexa-pkg`, and apt sources that are one snapshot. It has no Python, no R, and no `iptables`.
- Its `PATH` starts with `/opt/env/bin`. The entrypoint runs `iptables`, `sed`, `setpriv`, and more by name, as root. With an `iptables` in `/opt/env/bin` that only exits 0, the server started and a command opened a connection to the internet. The packages of a project are not trusted, and `r-base` alone puts a `sed` there.
- `COPY --chmod=0644` into a new folder gives the folder 0644 too. The hooks were then unreadable for uid 1000, the server reported nothing, and three of the four provenance layers were silent.

## The image

`images/sandbox/Dockerfile`, with the repository root as the context:

| Layer | Source | Compressed | Plain |
| --- | --- | --- | --- |
| `chromium-headless-shell` and its libraries, `BROWSER_PATH` | apt snapshot of `runtime` | 225 MB | 547 MB |
| `iptables`, `/workspace`, `/opt/provenance` | apt snapshot of `runtime` | 0.9 MB | 9.7 MB |
| `sandbox-server` | `images/sandbox-base/server/` | 2.7 MB | 6.4 MB |
| `sandbox-entrypoint.sh`, `inflexa-seed-caches.sh` | `images/sandbox-base/` | < 0.01 MB | 0.02 MB |
| `provtrack.so`, `sitecustomize.py`, `Rprofile.site` | `images/sandbox-base/provenance/` | 0.01 MB | 0.08 MB |

The sum without the browser is 3.6 MB. `runtime` itself is 52 MB. Thus the sandbox is 280 MB, against 1.1 GB of `sandbox-base` on arm64.

## Decisions

- **The name is `images/sandbox/`**, the name of the image of the issue, `ghcr.io/inflexa-ai/sandbox`.
- **The native hook compiles in a stage `FROM` the same `runtime` digest**, with `gcc` from its apt snapshot. Thus the glibc is equal by construction, and a new digest is one changed line.
- **The entrypoint sets its own `PATH`** to the system directories, and gives the `PATH` of the container to the server at the last step. One alternative was an absolute path for each command. It needs a change at each new command, and the seed script has the same need. The other was a `PATH` with `/opt/env/bin` behind the system directories. It breaks the contract of `runtime`.
- **The browser is below the thin layers**, because it changes least.
- **The seed script does not change.** It reads `/mnt/libs/farm`, which is absent here, thus it does nothing, and numba writes to `$HOME`. The place of the prepared caches in the new system is open until inflexa-packages#8 and inflexa#1026.
- **No SBOM and no image record.** The SBOM belongs to the publication. The record goes away: inflexa#1026 reads `project.lock` in its place.
- **The check uses the scripts that prove `sandbox-base`.** They get one option, `--env-from <container>`, that mounts the volumes of that container read-only. No second firewall test and no second provenance corpus.
- **The environment of the check** is a small lockfile, `images/sandbox/check/pixi.lock`: `r-base`, Python, plotly, kaleido, and `bedtools`, for the two architectures, all from public channels. One container fills anonymous volumes with it, in 21 s. They go with that container.

## Acceptance of inflexa#1025

| Line | State after this change |
| --- | --- |
| About 15 MB on `runtime` | proved, 3.6 MB. The browser of the later decision adds 225 MB |
| Zero compilers | proved |
| Go tests, exec token, provenance, firewall | proved on arm64. On amd64 under emulation all but the provenance corpus, because `strace` cannot trace there. The three hook layers report the same on the two architectures for one script of each language |
| A read-only `/opt/env` runs R, Python, and CLI tools | proved |
| `fig.write_image()` offline | proved |
| Multi-arch publication, SBOM, attestation | waits for the first publication |
| The spec loses rocker, Node, Java, and `/opt/conda` | waits for the switch: `sandbox-base` still has them |
| Seed of the caches from `/opt/env` or the project | waits for inflexa-packages#8 and inflexa#1026 |

## Responsibility map

The files without a folder are in `images/sandbox/` or `images/sandbox-base/`.

| Id | Rule | Enforced by | Test (function of `check.py`) | Findings |
| --- | --- | --- | --- | --- |
| M1 | The firewall holds for each content of `/opt/env` and `/opt/tools` | `sandbox-entrypoint.sh` (its own `PATH`) | `check_hostile_environment`: a program for each name of the system directories, in the two folders | probe, R4, R12 |
| M2 | Root and the entrypoint run only programs of the image, and the server is the one of the image | `sandbox-entrypoint.sh` (its own `PATH`, two absolute paths) | `check_hostile_environment`: firewall, `SANDBOX_UID`, `SANDBOX_KEEP_GROUPS`, and unprivileged | probe, R4, R12 |
| M3 | The server and its commands get the `PATH` of the container | `sandbox-entrypoint.sh` (`_workload_path`) | `check_hostile_environment`, `check_environment` | |
| M4 | Uid 1000 can read each hook, and each provenance layer reports | `Dockerfile` (`install -d /opt/provenance`) | `check_provenance` | probe, W1 |
| M5 | The workload cannot write `/opt/env` and `/opt/tools` | With no mount: `runtime` (owner root, 0755). With a mount: only the `:ro` of the host that mounts, thus missing in the harness until inflexa#1026 | `check_read_only`, with a mount that is `:ro` | R3 |
| M6 | Each route but `/health` needs the exec token | `server/main.go`, `newMux` | `check_server_tests`, `check_firewall` | |
| M7 | The workload has no capability, no root group, and no new privileges | `sandbox-entrypoint.sh`, `verifyPrivilegeDrop` | `check_firewall` | |
| M8 | No compiler, no R, no Python, no Node, and no Java in the image. The Perl of Debian comes with `runtime` | `Dockerfile` (builder stages) | `check_no_compiler` | R7 |
| M9 | glibc of the hook = glibc of `runtime` | `Dockerfile` (`provtrack-builder` starts `FROM runtime`) | by construction, and M4 | |
| M10 | The shared files have one source | `Dockerfile` (`COPY images/sandbox-base/...`) | by construction | R8 |
| M11 | `sandbox-base` behaves the same with the new entrypoint | no other file of its build changes | one run on the published image with each entrypoint: the firewall script, and the `PATH`, the ids, the capabilities, and the egress of a command for each kind of start, `SANDBOX_KEEP_GROUPS` included | W2 |
| M12 | A check that did not run, that failed, or that does not end, fails `check.py` | `check.py`: `main` refuses `python -O`, a poll has a deadline, and a skip of IPv6 or of a server test is a failure | one mutation of the image for each check, one run with `-O`, and one command past the deadline | W3, S1, C04, C05, R2, R5 |
| M13 | The thin part is at most 15 MB, and the configuration is the contract | `Dockerfile` | `check_size` (each layer above `runtime` but the browser), `check_config` | W5, C03, R6 |
| M14 | R, Python, a tool, and an offline figure run on a read-only environment | `Dockerfile` (browser, `BROWSER_PATH`) | `check_environment` | W5 |
| M15 | `check.py` leaves no container and no volume | `check.py`, `container` | the lists of Docker before and after a run, and after a container that did not start | W5, R1 |
| M16 | Each workload user can write `$HOME` | `runtime` (`/home/sandbox` has the mode 1777) | `check_hostile_environment`, with uid 1000 and uid 1234 | S2 |

Access:

| Caller | Action | Answer |
| --- | --- | --- |
| Command of the workload | open an outbound connection | refused by the firewall |
| Command of the workload | write `/opt/env`, `/opt/tools`, `/opt/provenance` | refused |
| Command of the workload | change the firewall | refused, no capability |
| Package in `/opt/env` | run as root, or in place of the server | never |
| Process with no token | `/exec`, `/preview` | 401 |

Copies: the stage `server-builder` is in the two Dockerfiles, with the digest of Go and the flags of the build. A Dockerfile cannot take a stage of another one. A change of one must change the other, until the switch deletes `sandbox-base`. The image holds the shared files, and each build takes them again. The caches of the seed are a copy, and no cache exists here.

Concurrency: the change adds no pair of operations. The end of an exec sets `status` before `result`. A reader must read `result`, and the firewall script did not.

Decisions on the questions of the map (Linus, 2026-12-25):

1. The shared entrypoint sets its own `PATH`, and starts the server by its absolute path. The present `sandbox-base` has no hole: the system directories are first on its `PATH`.
2. No CI job in this change. The user decides after the measurement of `check.py`.
3. The false deletes of `sitecustomize.py` (a relative `os.remove` with a `dir_fd`) become an issue of their own.
4. No line in `.github/dependabot.yml` now. It comes with the switch.
