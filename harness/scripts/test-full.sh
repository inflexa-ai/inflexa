#!/usr/bin/env bash
#
# Run the FULL harness test suite (unit + DB + DBOS) against ONE pgvector
# Postgres. This script starts ONE container, exports `CORTEX_TEST_PG_URL` (a
# real OS-process env var, inherited by every module registry), runs
# `bun test`, and removes the container on exit (pass, fail, or interrupt).
# Three properties set it apart from the container fallback in
# src/__tests__/setup/postgres.ts:
#
#   - It needs no ryuk, because the exit trap removes the container.
#   - It keeps one container under `--isolate` and `--parallel`, where the
#     fallback starts one for each database test file.
#   - It matches CI, which sets `CORTEX_TEST_PG_URL` to one `services:`
#     container (see .github/workflows/test.yml).
#
# Point at an already-running dedicated Postgres instead by setting
# CORTEX_TEST_PG_URL before invoking — the script then skips container startup.
# The database must hold no relation that an extension does not own in `public`,
# because the test setup refuses a database that a host uses
# (src/__tests__/setup/require-dedicated-database.ts):
#
#   CORTEX_TEST_PG_URL=<url of a dedicated Postgres> bun run test:full
#
# Extra args pass through to `bun test`, e.g. `bun run test:full src/state`.
set -euo pipefail

cd "$(dirname "$0")/.."

if [ -n "${CORTEX_TEST_PG_URL:-}" ]; then
    echo "Using existing CORTEX_TEST_PG_URL — skipping container startup."
    exec bun test "$@"
fi

# The `docker` CLI's active context points at Docker Desktop's socket, which is
# absent on a machine where podman provides the container runtime. A podman
# machine serves the same Docker API at /var/run/docker.sock, so pinning
# DOCKER_HOST there aims the CLI at whichever runtime is actually up — and
# every docker call below, including the trap, inherits it from the process env.
if ! docker info >/dev/null 2>&1; then
    if [ -e /var/run/docker.sock ] && DOCKER_HOST=unix:///var/run/docker.sock docker info >/dev/null 2>&1; then
        export DOCKER_HOST=unix:///var/run/docker.sock
    else
        echo "No reachable container runtime: start Docker, or start a podman machine exposing its docker-compat socket at /var/run/docker.sock." >&2
        exit 1
    fi
fi

# The name and the trap exist before `docker run`, so an interrupt while the
# container starts still removes it. `docker rm -f -v` on a name that does not
# exist yet fails, and the trap ignores that.
NAME="cortex-test-pg-$$-$RANDOM"
trap 'docker rm -f -v "$NAME" >/dev/null 2>&1 || true' EXIT

CID=$(docker run -d --rm --name "$NAME" \
    --tmpfs /var/lib/postgresql \
    -e POSTGRES_USER=cortex -e POSTGRES_PASSWORD=cortex -e POSTGRES_DB=cortex \
    -p 127.0.0.1::5432 \
    pgvector/pgvector:pg18 \
    postgres -c fsync=off -c synchronous_commit=off -c full_page_writes=off)

for _ in $(seq 1 60); do
    docker exec "$CID" pg_isready -U cortex -d cortex >/dev/null 2>&1 && break
    sleep 0.5
done

PORT=$(docker port "$CID" 5432/tcp | head -1 | cut -d: -f2)
export CORTEX_TEST_PG_URL="postgres://cortex:cortex@127.0.0.1:${PORT}/cortex"
echo "Postgres ready on 127.0.0.1:${PORT} (CORTEX_TEST_PG_URL set)."

bun test "$@"
