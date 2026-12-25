#!/usr/bin/env bash
# Measure sandbox provenance capture precision and recall against strace.
#
# Runs a deterministic corpus of Python, R, and CLI scripts (zero model calls)
# inside a built sandbox-base image through the real sandbox-server HTTP /exec
# API while tracing each execution with strace. Compares the read, write, and
# delete file sets reported by each provenance layer (preload, python, r,
# inotify) and their union against the strace ground truth, then writes JSON
# and Markdown reports with per-layer metrics and explicit blind-spot tables.
#
# Because sandbox-base intentionally does not ship strace or a static CLI
# binary, this runner builds a thin cached overlay image (adding only strace
# and busybox-static) without modifying any provenance hook, interpreter, or
# sandbox-server binary in the base image.
#
# Usage:
#   scripts/provenance-bench/run.sh [--image <ref>] [--env-from <container>] [--out-dir <dir>] \
#       [--json <file>] [--md <file>] [--keep-image]
#
# Env:
#   SANDBOX_BASE_IMAGE   sandbox-base image to measure (default: sandbox-base:local)
#   CTR                  docker or podman (default: whichever has a daemon)

set -euo pipefail

SUITE_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SANDBOX_BASE_IMAGE="${SANDBOX_BASE_IMAGE:-sandbox-base:local}"
OUT_DIR=""
JSON_OUT=""
MD_OUT=""
KEEP_IMAGE=0
ENV_ARGS=()

usage() {
    cat <<'EOF'
Usage: scripts/provenance-bench/run.sh [options]

Options:
  --image <ref>      sandbox-base image to measure (default: $SANDBOX_BASE_IMAGE or sandbox-base:local)
  --env-from <ctr>   mount the volumes of this container read-only, for an image that holds no language
  --out-dir <dir>    directory to write provenance-bench.json and provenance-bench.md
  --json <file>      explicit output path for the JSON report
  --md <file>        explicit output path for the Markdown report
  --keep-image       keep the temporary strace overlay image tag after exit
  -h, --help         show this help
EOF
}

while [[ $# -gt 0 ]]; do
    case "$1" in
        --image)
            [[ $# -ge 2 ]] || { echo "error: --image requires an argument" >&2; exit 2; }
            SANDBOX_BASE_IMAGE="$2"
            shift 2
            ;;
        --env-from)
            [[ $# -ge 2 ]] || { echo "error: --env-from requires an argument" >&2; exit 2; }
            ENV_ARGS=(--volumes-from "$2:ro")
            shift 2
            ;;
        --out-dir)
            [[ $# -ge 2 ]] || { echo "error: --out-dir requires an argument" >&2; exit 2; }
            OUT_DIR="$2"
            shift 2
            ;;
        --json)
            [[ $# -ge 2 ]] || { echo "error: --json requires an argument" >&2; exit 2; }
            JSON_OUT="$2"
            shift 2
            ;;
        --md)
            [[ $# -ge 2 ]] || { echo "error: --md requires an argument" >&2; exit 2; }
            MD_OUT="$2"
            shift 2
            ;;
        --keep-image)
            KEEP_IMAGE=1
            shift
            ;;
        -h|--help)
            usage
            exit 0
            ;;
        *)
            echo "error: unknown argument: $1" >&2
            usage >&2
            exit 2
            ;;
    esac
done

for bin in curl python3; do
    command -v "$bin" >/dev/null 2>&1 || {
        echo "error: required tool not found on PATH: $bin" >&2
        exit 1
    }
done

CTR="${CTR:-}"
if [[ -z "$CTR" ]]; then
    if docker info >/dev/null 2>&1; then CTR=docker
    elif podman info >/dev/null 2>&1; then CTR=podman
    else echo "error: neither docker nor podman has a running daemon" >&2; exit 1
    fi
fi

"$CTR" image inspect "$SANDBOX_BASE_IMAGE" >/dev/null 2>&1 || {
    echo "error: image not found locally: $SANDBOX_BASE_IMAGE" >&2
    echo "  build it first (scripts/sandbox-images-build-local.sh --base-only) or pull it" >&2
    exit 1
}

IMAGE_ID=$("$CTR" image inspect --format '{{.Id}}' "$SANDBOX_BASE_IMAGE")
REPO_DIGEST=$("$CTR" image inspect --format '{{if .RepoDigests}}{{index .RepoDigests 0}}{{end}}' "$SANDBOX_BASE_IMAGE")
IMAGE_ARCH=$("$CTR" image inspect --format '{{.Architecture}}' "$SANDBOX_BASE_IMAGE")
SHORT_ID="${IMAGE_ID#sha256:}"
SHORT_ID="${SHORT_ID:0:12}"
OVERLAY_IMAGE="inflexa-prov-bench:${SHORT_ID}"

WORK_DIR="$(mktemp -d)"
TRACE_DIR="$WORK_DIR/traces"
mkdir -p "$TRACE_DIR"
chmod 1777 "$TRACE_DIR" 2>/dev/null || true

BUILD_DIR="$WORK_DIR/build"
mkdir -p "$BUILD_DIR"

RUN_ID="$$-$RANDOM"
CONTAINER_NAME="inflexa-prov-bench-$RUN_ID"
CREATED_OVERLAY=0

cleanup() {
    "$CTR" rm -f "$CONTAINER_NAME" >/dev/null 2>&1 || true
    if [[ "$KEEP_IMAGE" -eq 0 && "$CREATED_OVERLAY" -eq 1 ]]; then
        "$CTR" rmi "$OVERLAY_IMAGE" >/dev/null 2>&1 || true
    fi
    rm -rf "$WORK_DIR"
}
trap cleanup EXIT

# Build a thin overlay image that adds only strace (ground-truth tracer) and
# busybox-static (statically linked ELF binary for static-binary blind-spot
# coverage), leaving /opt/provenance, sandbox-server, Python, R, and conda untouched.
cat > "$BUILD_DIR/Dockerfile" <<EOF
FROM ${SANDBOX_BASE_IMAGE}
USER root
RUN apt-get update -qq \
    && apt-get install -y -qq --no-install-recommends strace busybox-static \
    && rm -rf /var/lib/apt/lists/* \
    && mkdir -p /data /traces \
    && chmod 1777 /data /traces
USER sandbox
EOF

echo "Building thin strace harness overlay over $SANDBOX_BASE_IMAGE ($IMAGE_ARCH) ..." >&2
"$CTR" build -q -t "$OVERLAY_IMAGE" "$BUILD_DIR" >/dev/null
CREATED_OVERLAY=1

EXEC_TOKEN=$(python3 -c 'import secrets; print(secrets.token_hex(32))')

# Run sandbox-server as the unprivileged sandbox user (uid 1000) with
# SYS_PTRACE enabled so strace can trace child commands. /data lives on the
# container's native Linux overlayfs (not a host bind mount) so Linux inotify
# semantics match production on both macOS Docker Desktop and Linux hosts.
"$CTR" run -d \
    ${ENV_ARGS[@]+"${ENV_ARGS[@]}"} \
    --name "$CONTAINER_NAME" \
    --user 1000:1000 \
    --cap-add SYS_PTRACE \
    -p 127.0.0.1:0:8765 \
    -v "$TRACE_DIR:/traces:rw" \
    -e PROVENANCE_WATCH_DIRS=/data \
    -e "SANDBOX_EXEC_TOKEN=$EXEC_TOKEN" \
    -e EXEC_RECORD_DIR=/tmp/inflexa-exec-records \
    "$OVERLAY_IMAGE" >/dev/null

PORT_LINE=""
HOST_PORT=""
deadline=$((SECONDS + 20))
while [[ $SECONDS -lt $deadline ]]; do
    running=$("$CTR" inspect --format '{{.State.Running}}' "$CONTAINER_NAME" 2>/dev/null || echo "false")
    if [[ "$running" != "true" ]]; then
        echo "error: benchmark container exited before becoming healthy" >&2
        "$CTR" logs "$CONTAINER_NAME" >&2 || true
        exit 1
    fi
    if [[ -z "$HOST_PORT" ]]; then
        PORT_LINE=$("$CTR" port "$CONTAINER_NAME" 8765/tcp 2>/dev/null | head -n 1 || true)
        HOST_PORT="${PORT_LINE##*:}"
    fi
    if [[ -n "$HOST_PORT" ]]; then
        if body=$(curl --noproxy '*' -fsS --max-time 2 "http://127.0.0.1:$HOST_PORT/health" 2>/dev/null); then
            if python3 -c 'import json,sys; d=json.loads(sys.argv[1]); sys.exit(0 if d.get("status")=="ok" else 1)' "$body"; then
                break
            fi
        fi
    fi
    sleep 0.25
done

if [[ -z "$HOST_PORT" ]]; then
    echo "error: timed out waiting for sandbox-server /health" >&2
    "$CTR" logs "$CONTAINER_NAME" >&2 || true
    exit 1
fi

if [[ -n "$OUT_DIR" ]]; then
    mkdir -p "$OUT_DIR"
    [[ -z "$JSON_OUT" ]] && JSON_OUT="$OUT_DIR/provenance-bench.json"
    [[ -z "$MD_OUT" ]] && MD_OUT="$OUT_DIR/provenance-bench.md"
fi

BENCH_ARGS=(
    --ctr "$CTR"
    --container "$CONTAINER_NAME"
    --port "$HOST_PORT"
    --token "$EXEC_TOKEN"
    --trace-dir "$TRACE_DIR"
    --image-ref "$SANDBOX_BASE_IMAGE"
    --image-id "$IMAGE_ID"
    --repo-digest "$REPO_DIGEST"
    --image-arch "$IMAGE_ARCH"
)
[[ -n "$JSON_OUT" ]] && BENCH_ARGS+=(--json-out "$JSON_OUT")
[[ -n "$MD_OUT" ]] && BENCH_ARGS+=(--md-out "$MD_OUT")

python3 "$SUITE_DIR/bench.py" "${BENCH_ARGS[@]}"
