## 1. The boundary

- [x] 1.1 Write the hostile-environment check, and show that it fails with the present entrypoint
- [x] 1.2 Give the entrypoint its own `PATH`, and the `PATH` of the container to the server
- [x] 1.3 On the published `sandbox-base`, compare the present and the new entrypoint: the firewall script, the `PATH` of a command, and the three kinds of start (firewall, `SANDBOX_UID`, unprivileged)

## 2. The image

- [x] 2.1 Write `images/sandbox/Dockerfile`
- [x] 2.2 Write the lockfile of the check environment for `linux-64` and `linux-aarch64`

## 3. The checks

- [x] 3.1 Add `--env-from` to `scripts/sandbox-check-firewall.sh` and `scripts/provenance-bench/run.sh`, and end a poll at `result`
- [x] 3.2 Write `images/sandbox/check.py` with one check for each rule of the map
- [x] 3.3 Break each rule one time, and show that its check fails
- [x] 3.4 Run `check.py` on arm64, and on amd64 under emulation. The provenance corpus does not run there, because `strace` cannot trace under emulation. One native amd64 run is a condition of the switch (inflexa#1026)

## 4. The documents

- [x] 4.1 `images/README.md`, `images/sandbox/README.md`
