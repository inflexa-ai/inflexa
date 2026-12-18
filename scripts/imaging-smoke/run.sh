#!/usr/bin/env bash
# End-to-end medical imaging smoke check for dynamic package add and signed PROV.
#
# Verifies five stages against the published (or local) sandbox-provisioner and
# sandbox-base images with zero model calls and zero base-image rebuilds:
#   1. Dynamic acquire of pydicom, SimpleITK, tifffile, and scikit-image
#      through sandbox-provisioner behind the exact CLI egress allowlist.
#   2. Offline load validation (/opt/inflexa/load-check.py) inside a --network
#      none sandbox-base container.
#   3. Per-library smoke validators (scripts/lib-validator/{pydicom,SimpleITK,
#      tifffile,scikit-image}.py) inside a --network none sandbox-base container.
#   4. Synthetic DICOM (pydicom + SimpleITK) and pyramidal TIFF (tifffile +
#      scikit-image) offline read and feature extraction through live
#      sandbox-server /exec behind SANDBOX_EGRESS_FIREWALL=1.
#   5. W3C PROV-JSON generation, Ed25519 signing, attestation verification,
#      zero-PHI audit, and hashed `used` lineage verification through
#      @inflexa-ai/harness and @inflexa-ai/prov-kernel.
#
# Optional --check-openslide also confirms that openslide-python fails load
# validation alone without libopenslide in sandbox-base and passes + reads
# synthetic pyramidal TIFF offline when paired with openslide-bin.
#
# Usage:
#   scripts/imaging-smoke/run.sh [--sandbox-image <ref>] [--provisioner-image <ref>] \
#       [--platform <linux/arm64|linux/amd64>] [--out-dir <dir>] \
#       [--check-openslide] [--keep]
#
# Env:
#   SANDBOX_BASE_IMAGE    sandbox-base image ref (default: pinned tag in cli/src/modules/libs/images.ts)
#   PROVISIONER_IMAGE     sandbox-provisioner image ref (default: derived from SANDBOX_BASE_IMAGE)
#   CTR                   docker or podman (default: whichever has a daemon)

set -euo pipefail

SUITE_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SUITE_DIR/../.." && pwd)"
VALIDATOR_DIR="$REPO_ROOT/scripts/lib-validator"

DEFAULT_SANDBOX_IMAGE="ghcr.io/inflexa-ai/sandbox-base:20261124-5173d0a"
SANDBOX_IMAGE="${SANDBOX_BASE_IMAGE:-$DEFAULT_SANDBOX_IMAGE}"
PROVISIONER_IMAGE="${PROVISIONER_IMAGE:-}"
PLATFORM=""
OUT_DIR=""
CHECK_OPENSLIDE=0
KEEP=0

ACQUIRE_EGRESS_ALLOW="pypi.org,files.pythonhosted.org,packagemanager.posit.co,p3m.dev,rspm-sync.rstudio.com,cran.r-project.org,bioconductor.org"

usage() {
    cat <<'EOF'
Usage: scripts/imaging-smoke/run.sh [options]

Options:
  --sandbox-image <ref>      sandbox-base image ref (default: $SANDBOX_BASE_IMAGE or pinned release tag)
  --provisioner-image <ref>  sandbox-provisioner image ref (default: derived from --sandbox-image)
  --platform <os/arch>       explicit container platform, e.g. linux/arm64 or linux/amd64
  --out-dir <dir>            write provenance.prov.json, attestation.json, summary.json, and feature outputs
  --check-openslide          also verify openslide-python alone fails and openslide-python + openslide-bin passes
  --keep                     keep the temporary throwaway store and bundle directory
  -h, --help                 show this help
EOF
}

while [[ $# -gt 0 ]]; do
    case "$1" in
        --sandbox-image)
            [[ $# -ge 2 ]] || { echo "error: --sandbox-image requires an argument" >&2; exit 2; }
            SANDBOX_IMAGE="$2"
            shift 2
            ;;
        --provisioner-image)
            [[ $# -ge 2 ]] || { echo "error: --provisioner-image requires an argument" >&2; exit 2; }
            PROVISIONER_IMAGE="$2"
            shift 2
            ;;
        --platform)
            [[ $# -ge 2 ]] || { echo "error: --platform requires an argument" >&2; exit 2; }
            PLATFORM="$2"
            shift 2
            ;;
        --out-dir)
            [[ $# -ge 2 ]] || { echo "error: --out-dir requires an argument" >&2; exit 2; }
            OUT_DIR="$2"
            shift 2
            ;;
        --check-openslide)
            CHECK_OPENSLIDE=1
            shift
            ;;
        --keep)
            KEEP=1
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

if [[ -z "$PROVISIONER_IMAGE" ]]; then
    PROVISIONER_IMAGE="${SANDBOX_IMAGE/sandbox-base/sandbox-provisioner}"
fi

for bin in python3 bun curl; do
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

PLATFORM_ARGS=()
if [[ -n "$PLATFORM" ]]; then
    PLATFORM_ARGS=(--platform "$PLATFORM")
fi

WORK_DIR="$(mktemp -d)"
STORE_ROOT="$WORK_DIR/store-root"
mkdir -p "$STORE_ROOT/store" "$STORE_ROOT/farms/smoke/python/site-packages" "$STORE_ROOT/farm"
CONTAINER_NAME="inflexa-imaging-smoke-$$-$RANDOM"

cleanup() {
    "$CTR" rm -f "$CONTAINER_NAME" >/dev/null 2>&1 || true
    if [[ "$KEEP" -eq 0 ]]; then
        # The provisioner writes root-owned store entries; clear them inside a container before host rm.
        "$CTR" run --rm ${PLATFORM_ARGS[@]+"${PLATFORM_ARGS[@]}"} \
            --entrypoint /bin/sh \
            -v "$WORK_DIR:/cleanup:rw" \
            "$PROVISIONER_IMAGE" \
            -c "rm -rf /cleanup/store-root" >/dev/null 2>&1 || true
        rm -rf "$WORK_DIR"
    else
        echo "kept: $WORK_DIR"
    fi
}
trap cleanup EXIT

echo "=== Medical imaging dynamic-add + offline PROV smoke ==="
echo "  runtime:     $CTR ${PLATFORM:-host-default}"
echo "  provisioner: $PROVISIONER_IMAGE"
echo "  sandbox:     $SANDBOX_IMAGE"

# --- Phase 1: Dynamic acquire (unqualified, exact CLI allowlist) ------------
echo
echo "--- Phase 1: Dynamic acquire (pydicom, SimpleITK, tifffile, scikit-image) ---"
"$CTR" run --rm ${PLATFORM_ARGS[@]+"${PLATFORM_ARGS[@]}"} \
    --cap-add NET_ADMIN \
    -e "INFLEXA_EGRESS_ALLOW=$ACQUIRE_EGRESS_ALLOW" \
    -v "$STORE_ROOT:/mnt/libs:rw" \
    "$PROVISIONER_IMAGE" \
    acquire --report /mnt/libs/.acquire-imaging.json \
    pydicom SimpleITK tifffile scikit-image

python3 - "$STORE_ROOT/.acquire-imaging.json" "$STORE_ROOT/deps.json" <<'PY'
import json, os, sys
report = json.load(open(sys.argv[1]))
deps_path = sys.argv[2]
assert not os.path.exists(deps_path), "deps.json must stay untouched before load validation"
outcomes = {o["spec"]: o for o in report["outcomes"]}
for spec in ("pydicom", "SimpleITK", "tifffile", "scikit-image"):
    assert spec in outcomes, f"missing outcome for {spec}"
    assert outcomes[spec]["outcome"] == "acquired", f"{spec} was not acquired: {outcomes[spec]}"
print(f"  ok   4/4 specs acquired ({len(report['nodes'])} staged distributions, deps.json untouched)")
PY

# --- Phase 2: Offline load validation in no-egress sandbox-base -------------
echo
echo "--- Phase 2: Offline load-check in --network none sandbox-base ---"
"$CTR" run --rm ${PLATFORM_ARGS[@]+"${PLATFORM_ARGS[@]}"} \
    --network none --cap-drop ALL --security-opt no-new-privileges \
    -v "$STORE_ROOT:/mnt/libs:ro" \
    --entrypoint /usr/bin/python3 \
    "$SANDBOX_IMAGE" \
    /opt/inflexa/load-check.py --nodes /mnt/libs/.acquire-imaging.json > "$WORK_DIR/load-check.json"

python3 - "$WORK_DIR/load-check.json" <<'PY'
import json, sys
res = json.load(open(sys.argv[1]))["results"]
bad = [r for r in res if not r.get("ok")]
assert not bad, f"load-check failures: {bad}"
print(f"  ok   {len(res)}/{len(res)} staged Python distributions loaded cleanly offline")
PY

# --- Optional openslide probe before farm linking ---------------------------
OPENSLIDE_ARGS=()
if [[ "$CHECK_OPENSLIDE" -eq 1 ]]; then
    echo
    echo "--- OpenSlide check: openslide-python alone vs openslide-python + openslide-bin ---"
    "$CTR" run --rm ${PLATFORM_ARGS[@]+"${PLATFORM_ARGS[@]}"} \
        --cap-add NET_ADMIN \
        -e "INFLEXA_EGRESS_ALLOW=$ACQUIRE_EGRESS_ALLOW" \
        -v "$STORE_ROOT:/mnt/libs:rw" \
        "$PROVISIONER_IMAGE" \
        acquire --report /mnt/libs/.acquire-openslide-alone.json \
        openslide-python

    set +e
    "$CTR" run --rm ${PLATFORM_ARGS[@]+"${PLATFORM_ARGS[@]}"} \
        --network none --cap-drop ALL --security-opt no-new-privileges \
        -v "$STORE_ROOT:/mnt/libs:ro" \
        --entrypoint /usr/bin/python3 \
        "$SANDBOX_IMAGE" \
        /opt/inflexa/load-check.py --nodes /mnt/libs/.acquire-openslide-alone.json > "$WORK_DIR/openslide-alone.json"
    alone_rc=$?
    set -e
    if [[ "$alone_rc" -eq 0 ]]; then
        echo "FAIL: openslide-python unexpectedly passed load-check without libopenslide or openslide-bin" >&2
        exit 1
    fi
    echo "  ok   openslide-python alone fails load-check without libopenslide (exit $alone_rc)"

    "$CTR" run --rm ${PLATFORM_ARGS[@]+"${PLATFORM_ARGS[@]}"} \
        --cap-add NET_ADMIN \
        -e "INFLEXA_EGRESS_ALLOW=$ACQUIRE_EGRESS_ALLOW" \
        -v "$STORE_ROOT:/mnt/libs:rw" \
        "$PROVISIONER_IMAGE" \
        acquire --report /mnt/libs/.acquire-openslide-pair.json \
        openslide-python openslide-bin

    "$CTR" run --rm ${PLATFORM_ARGS[@]+"${PLATFORM_ARGS[@]}"} \
        --network none --cap-drop ALL --security-opt no-new-privileges \
        -v "$STORE_ROOT:/mnt/libs:ro" \
        --entrypoint /usr/bin/python3 \
        "$SANDBOX_IMAGE" \
        /opt/inflexa/load-check.py --nodes /mnt/libs/.acquire-openslide-pair.json > "$WORK_DIR/openslide-pair.json"
    echo "  ok   openslide-python + openslide-bin pass offline load-check together"
    OPENSLIDE_ARGS=(--openslide)
fi

# --- Link farm symlinks for all acquired Python distributions ---------------
python3 - "$STORE_ROOT" "$CHECK_OPENSLIDE" <<'PY'
import json, os, sys
from pathlib import Path

root = Path(sys.argv[1])
include_openslide = sys.argv[2] == "1"
reports = [root / ".acquire-imaging.json"]
if include_openslide:
    reports.append(root / ".acquire-openslide-pair.json")

site = root / "farms" / "smoke" / "python" / "site-packages"
for report_path in reports:
    report = json.loads(report_path.read_text())
    for store_dir, node in report["nodes"].items():
        if node.get("track") != "python":
            continue
        src_dir = root / "store" / store_dir
        for entry in sorted(src_dir.iterdir()):
            if entry.name.startswith(".inflexa-"):
                continue
            dst = site / entry.name
            if not dst.exists() and not dst.is_symlink():
                os.symlink(f"/mnt/libs/store/{store_dir}/{entry.name}", dst)
PY

# --- Phase 3: Per-library validators inside --network none sandbox-base -----
echo
echo "--- Phase 3: Per-library validators (no-egress sandbox-base) ---"
for validator in pydicom.py SimpleITK.py tifffile.py scikit-image.py; do
    "$CTR" run --rm ${PLATFORM_ARGS[@]+"${PLATFORM_ARGS[@]}"} \
        --network none --cap-drop ALL --security-opt no-new-privileges \
        -v "$STORE_ROOT:/mnt/libs:ro" \
        -v "$STORE_ROOT/farms/smoke:/mnt/libs/farm:ro" \
        -v "$VALIDATOR_DIR:/opt/lib-validator:ro" \
        --entrypoint /usr/bin/python3 \
        "$SANDBOX_IMAGE" \
        "/opt/lib-validator/$validator"
done

# --- Phase 4: Live sandbox-server offline DICOM + WSI + provenance capture --
echo
echo "--- Phase 4: Offline DICOM + pyramidal TIFF extraction via sandbox-server ---"
EXEC_TOKEN=$(python3 -c 'import secrets; print(secrets.token_hex(32))')

# Production Docker egress firewall posture: entrypoint installs iptables OUTPUT DROP
# as root with NET_ADMIN, then drops to uid 1000 with empty capability bounding set.
"$CTR" run -d ${PLATFORM_ARGS[@]+"${PLATFORM_ARGS[@]}"} \
    --name "$CONTAINER_NAME" \
    --user 0:0 \
    --cap-drop ALL --cap-add NET_ADMIN --cap-add SETUID --cap-add SETGID --cap-add SETPCAP \
    --security-opt no-new-privileges \
    -p 127.0.0.1:0:8765 \
    -v "$STORE_ROOT:/mnt/libs:ro" \
    -v "$STORE_ROOT/farms/smoke:/mnt/libs/farm:ro" \
    -e "SANDBOX_EGRESS_FIREWALL=1" \
    -e "PROVENANCE_WATCH_DIRS=/workspace/analysis" \
    -e "SANDBOX_EXEC_TOKEN=$EXEC_TOKEN" \
    -e "EXEC_RECORD_DIR=/tmp/inflexa-exec-records" \
    "$SANDBOX_IMAGE" >/dev/null

HOST_PORT=""
PORT_LINE=""
HEALTHY=0
deadline=$((SECONDS + 45))
while [[ $SECONDS -lt $deadline ]]; do
    running=$("$CTR" inspect --format '{{.State.Running}}' "$CONTAINER_NAME" 2>/dev/null || echo "false")
    if [[ "$running" != "true" ]]; then
        echo "error: sandbox container exited before becoming healthy" >&2
        "$CTR" logs "$CONTAINER_NAME" >&2 || true
        exit 1
    fi
    if [[ -z "$HOST_PORT" ]]; then
        PORT_LINE=$("$CTR" port "$CONTAINER_NAME" 8765/tcp 2>/dev/null | awk 'NR==1 {print; exit}' || true)
        HOST_PORT="${PORT_LINE##*:}"
    fi
    if [[ -n "$HOST_PORT" ]]; then
        if body=$(curl --noproxy '*' -fsS --max-time 2 "http://127.0.0.1:$HOST_PORT/health" 2>/dev/null); then
            if python3 -c 'import json,sys; d=json.loads(sys.argv[1]); sys.exit(0 if d.get("status")=="ok" else 1)' "$body"; then
                HEALTHY=1
                break
            fi
        fi
    fi
    sleep 0.25
done

if [[ "$HEALTHY" -ne 1 ]]; then
    echo "error: timed out waiting for sandbox-server /health (port=${HOST_PORT:-unset}, port_line=${PORT_LINE:-empty})" >&2
    "$CTR" logs "$CONTAINER_NAME" >&2 || true
    exit 1
fi

BUNDLE_PATH="$WORK_DIR/exec-bundle.json"
python3 "$SUITE_DIR/smoke.py" \
    --port "$HOST_PORT" \
    --token "$EXEC_TOKEN" \
    --out-bundle "$BUNDLE_PATH" \
    ${OPENSLIDE_ARGS[@]+"${OPENSLIDE_ARGS[@]}"}

# --- Phase 5: Signed PROV-JSON generation + verification --------------------
echo
echo "--- Phase 5: Signed PROV-JSON & hashed 'used' entity verification ---"
PROV_ARGS=(--bundle "$BUNDLE_PATH")
if [[ -n "$OUT_DIR" ]]; then
    PROV_ARGS+=(--out-dir "$OUT_DIR")
fi
bun "$SUITE_DIR/build_prov.ts" "${PROV_ARGS[@]}"

echo
echo "PASS: medical imaging dynamic add, offline read/QC, and signed PROV checks succeeded."
