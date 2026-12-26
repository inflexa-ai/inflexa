#!/usr/bin/env bash
# End-to-end checks for the sandbox egress firewall on a built sandbox-base image.
#
# Drives a real sandbox-base container under the exact launch posture of
# harness/src/sandbox/docker-client.ts (--user 0:0, minimal setup capabilities,
# no-new-privileges, loopback-only port publication, SANDBOX_EGRESS_FIREWALL=1,
# and a minted SANDBOX_EXEC_TOKEN), records the immutable image digest, and
# verifies the five confinement guarantees:
#
#   1. Outbound IPv4 TCP and DNS traffic fails inside an /exec call.
#   2. Outbound IPv6 traffic fails when the container has an IPv6 stack
#      (tested on a temporary dual-stack bridge against a live peer container
#      so the probe stays non-vacuous even on IPv4-only CI runners).
#   3. Host-to-container poll transport on the published loopback port succeeds
#      (GET /health, exec-token enforcement, POST /exec, GET /exec/{execId}).
#   4. The workload process runs with non-root UID, non-root primary and
#      supplementary GIDs, empty CapEff and CapBnd, and NoNewPrivs=1.
#   5. An entrypoint override (--entrypoint sandbox-server) with
#      SANDBOX_EGRESS_FIREWALL=1 fails closed at startup (verifyPrivilegeDrop).
#
# Usage: scripts/sandbox-check-firewall.sh [--image <ref>] [--env-from <container>]
# Env:
#   SANDBOX_BASE_IMAGE   the image to check (default sandbox-base:local)
#   CTR                  docker or podman (default: whichever has a daemon)

set -uo pipefail

SANDBOX_BASE_IMAGE="${SANDBOX_BASE_IMAGE:-sandbox-base:local}"
ENV_ARGS=()

usage() {
    cat <<'EOF'
Usage: scripts/sandbox-check-firewall.sh [--image <ref>] [--env-from <container>]

  --env-from   Mount the volumes of this container read-only, for an image that
               holds no python3 of its own

Environment:
  SANDBOX_BASE_IMAGE   Image reference to check (default: sandbox-base:local)
  CTR                  Container engine: docker or podman (auto-detected)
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

IMAGE_ID=$("$CTR" image inspect --format '{{.Id}}' "$SANDBOX_BASE_IMAGE" 2>/dev/null || true)
REPO_DIGEST=$("$CTR" image inspect --format '{{if .RepoDigests}}{{index .RepoDigests 0}}{{end}}' "$SANDBOX_BASE_IMAGE" 2>/dev/null || true)
if [[ -z "$IMAGE_ID" ]]; then
    echo "error: could not read immutable image digest for $SANDBOX_BASE_IMAGE" >&2
    exit 1
fi

TMP_DIR="$(mktemp -d)"
RUN_ID="$$-$RANDOM"
CONTAINERS=()
NETWORKS=()

cleanup() {
    local c n
    for c in "${CONTAINERS[@]+"${CONTAINERS[@]}"}"; do
        "$CTR" rm -f "$c" >/dev/null 2>&1 || true
    done
    for n in "${NETWORKS[@]+"${NETWORKS[@]}"}"; do
        "$CTR" network rm "$n" >/dev/null 2>&1 || true
    done
    rm -rf "$TMP_DIR"
}
trap cleanup EXIT

PASS=0
FAIL=0

check() { # check <name> <ok:0|1> [detail]
    local name="$1" ok="$2" detail="${3:-}"
    if [[ "$ok" -eq 0 ]]; then
        PASS=$((PASS + 1))
        echo "PASS: $name"
    else
        FAIL=$((FAIL + 1))
        echo "FAIL: $name"
        if [[ -n "$detail" ]]; then
            printf '  detail: %s\n' "$detail"
        fi
    fi
}

mint_token() {
    python3 -c 'import secrets; print(secrets.token_hex(32))'
}

start_confined_container() { # start_confined_container <name> <token> [extra-run-args...]
    local cname="$1" token="$2"
    shift 2
    CONTAINERS+=("$cname")
    "$CTR" run -d \
        ${ENV_ARGS[@]+"${ENV_ARGS[@]}"} \
        --name "$cname" \
        --user 0:0 \
        --cap-drop ALL \
        --cap-add NET_ADMIN \
        --cap-add SETUID \
        --cap-add SETGID \
        --cap-add SETPCAP \
        --security-opt no-new-privileges \
        -p 127.0.0.1:0:8765 \
        -e SANDBOX_EGRESS_FIREWALL=1 \
        -e "SANDBOX_EXEC_TOKEN=$token" \
        -e EXEC_RECORD_DIR=/tmp/inflexa-exec-records \
        "$@" \
        "$SANDBOX_BASE_IMAGE" >/dev/null
}

PORT_LINE=""
HOST_PORT=""

wait_for_health() { # wait_for_health <cname> <timeout_sec>
    local cname="$1" timeout_sec="${2:-20}"
    local deadline=$((SECONDS + timeout_sec))
    PORT_LINE=""
    HOST_PORT=""

    while [[ $SECONDS -lt $deadline ]]; do
        local running
        running=$("$CTR" inspect --format '{{.State.Running}}' "$cname" 2>/dev/null || echo "false")
        if [[ "$running" != "true" ]]; then
            echo "error: container $cname exited before becoming healthy" >&2
            "$CTR" logs "$cname" >&2 || true
            return 1
        fi
        if [[ -z "$HOST_PORT" ]]; then
            PORT_LINE=$("$CTR" port "$cname" 8765/tcp 2>/dev/null | head -n 1 || true)
            HOST_PORT="${PORT_LINE##*:}"
        fi
        if [[ -n "$HOST_PORT" ]]; then
            local body
            if body=$(curl --noproxy '*' -fsS --max-time 2 "http://127.0.0.1:$HOST_PORT/health" 2>/dev/null); then
                if python3 -c 'import json,sys; d=json.loads(sys.argv[1]); sys.exit(0 if d.get("status")=="ok" else 1)' "$body"; then
                    return 0
                fi
            fi
        fi
        sleep 0.25
    done

    echo "error: timed out waiting for /health on $cname (port=${HOST_PORT:-unset})" >&2
    "$CTR" logs "$cname" >&2 || true
    return 1
}

run_exec() { # run_exec <port> <token> <exec_id> <out_json> <command...>
    local port="$1" token="$2" exec_id="$3" out_json="$4"
    shift 4

    local req_file="$TMP_DIR/req-$exec_id.json"
    local submit_file="$TMP_DIR/submit-$exec_id.json"
    python3 -c '
import json, sys
exec_id = sys.argv[1]
cmd = sys.argv[2:]
print(json.dumps({"execId": exec_id, "command": cmd, "timeoutSeconds": 20}))
' "$exec_id" "$@" > "$req_file"

    local submit_code
    submit_code=$(curl --noproxy '*' -sS --max-time 5 -o "$submit_file" -w '%{http_code}' \
        -X POST "http://127.0.0.1:$port/exec" \
        -H "Authorization: Bearer $token" \
        -H "Content-Type: application/json" \
        --data-binary "@$req_file" 2>/dev/null || echo "000")
    if [[ "$submit_code" != "202" ]]; then
        echo "POST /exec returned HTTP $submit_code: $(cat "$submit_file" 2>/dev/null || true)" >&2
        return 1
    fi

    local deadline=$((SECONDS + 25))
    while [[ $SECONDS -lt $deadline ]]; do
        local poll_code
        poll_code=$(curl --noproxy '*' -sS --max-time 5 -o "$out_json" -w '%{http_code}' \
            -H "Authorization: Bearer $token" \
            "http://127.0.0.1:$port/exec/$exec_id?since=0" 2>/dev/null || echo "000")
        if [[ "$poll_code" != "200" ]]; then
            echo "GET /exec/$exec_id returned HTTP $poll_code" >&2
            return 1
        fi
        # The server sets the status before it stores the result, thus only the result ends the poll.
        local exit_code
        exit_code=$(python3 -c 'import json,sys; print((json.load(open(sys.argv[1])).get("result") or {}).get("exitCode", ""))' "$out_json")
        if [[ "$exit_code" == "0" ]]; then
            return 0
        fi
        if [[ -n "$exit_code" ]]; then
            echo "exec $exec_id ended with exitCode=$exit_code" >&2
            return 1
        fi
        sleep 0.2
    done

    echo "timed out polling exec $exec_id" >&2
    return 1
}

wait_for_exit() { # wait_for_exit <cname> <timeout_sec> -> prints exit code, returns 0 if exited
    local cname="$1" timeout_sec="${2:-10}"
    local deadline=$((SECONDS + timeout_sec))
    while [[ $SECONDS -lt $deadline ]]; do
        local state
        state=$("$CTR" inspect --format '{{.State.Running}} {{.State.ExitCode}}' "$cname" 2>/dev/null || echo "false 255")
        local running="${state%% *}"
        local code="${state##* }"
        if [[ "$running" != "true" ]]; then
            echo "$code"
            return 0
        fi
        sleep 0.2
    done
    return 1
}

echo "=== sandbox egress firewall E2E checks ==="
echo "engine:      $CTR"
echo "image:       $SANDBOX_BASE_IMAGE"
echo "image_id:    $IMAGE_ID"
echo "repo_digest: ${REPO_DIGEST:-<none (local build)>}"
echo

# ---------------------------------------------------------------------------
# Start primary confined container on the default bridge (exact harness posture)
# ---------------------------------------------------------------------------
MAIN_CTR="inflexa-fw-e2e-main-$RUN_ID"
MAIN_TOKEN="$(mint_token)"

if ! start_confined_container "$MAIN_CTR" "$MAIN_TOKEN"; then
    check "confined sandbox-base container starts" 1 "docker run failed"
    echo
    echo "=== $PASS passed, $FAIL failed ==="
    exit 1
fi

if wait_for_health "$MAIN_CTR" 20; then
    MAIN_PORT="$HOST_PORT"
    MAIN_PORT_LINE="$PORT_LINE"
    check "host-to-container GET /health succeeds on published loopback port" 0
else
    check "host-to-container GET /health succeeds on published loopback port" 1 "container failed health check"
    echo
    echo "=== $PASS passed, $FAIL failed ==="
    exit 1
fi

# ---------------------------------------------------------------------------
# Check 3: Host-to-container poll transport on published loopback port
# ---------------------------------------------------------------------------
if [[ "$MAIN_PORT_LINE" == 127.0.0.1:* ]]; then
    check "published port binds loopback 127.0.0.1 only ($MAIN_PORT_LINE)" 0
else
    check "published port binds loopback 127.0.0.1 only" 1 "got $MAIN_PORT_LINE"
fi

UNAUTH_CODE=$(curl --noproxy '*' -sS --max-time 5 -o /dev/null -w '%{http_code}' \
    -X POST "http://127.0.0.1:$MAIN_PORT/exec" \
    -H "Content-Type: application/json" \
    -d '{"execId":"fw-unauth","command":["/bin/true"]}' 2>/dev/null || echo "000")
check "unauthenticated POST /exec is rejected with HTTP 401" \
    "$([[ "$UNAUTH_CODE" == "401" ]]; echo $?)" \
    "expected 401, got $UNAUTH_CODE"

TRANSPORT_OUT="$TMP_DIR/transport.json"
if run_exec "$MAIN_PORT" "$MAIN_TOKEN" "fw-transport" "$TRANSPORT_OUT" /bin/sh -c "printf 'poll-ok\n'"; then
    transport_ok=$(python3 -c '
import json, sys
d = json.load(open(sys.argv[1]))
r = d.get("result") or {}
ok = d.get("status") == "completed" and r.get("exitCode") == 0 and r.get("stdout") == "poll-ok\n"
print("ok" if ok else json.dumps(d))
' "$TRANSPORT_OUT")
    check "authenticated POST /exec and GET /exec/{execId} poll completes cleanly" \
        "$([[ "$transport_ok" == "ok" ]]; echo $?)" \
        "$transport_ok"
else
    check "authenticated POST /exec and GET /exec/{execId} poll completes cleanly" 1 "poll transport failed"
fi

LO_OUT="$TMP_DIR/loopback.json"
if run_exec "$MAIN_PORT" "$MAIN_TOKEN" "fw-loopback" "$LO_OUT" \
    python3 -c '
import json, urllib.request
with urllib.request.urlopen("http://127.0.0.1:8765/health", timeout=3) as resp:
    data = json.loads(resp.read().decode())
    assert resp.status == 200 and data.get("status") == "ok", data
print("loopback-ok")
'; then
    lo_rc=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["result"]["exitCode"])' "$LO_OUT")
    check "in-container loopback traffic remains allowed (-o lo -j ACCEPT)" \
        "$([[ "$lo_rc" == "0" ]]; echo $?)" \
        "exitCode=$lo_rc"
else
    check "in-container loopback traffic remains allowed (-o lo -j ACCEPT)" 1 "exec failed"
fi

# ---------------------------------------------------------------------------
# Check 4: Workload privilege drop (UID, GID, supplementary groups, caps)
# ---------------------------------------------------------------------------
PRIV_OUT="$TMP_DIR/priv.json"
if run_exec "$MAIN_PORT" "$MAIN_TOKEN" "fw-priv" "$PRIV_OUT" \
    python3 -c '
import json, os, subprocess

status = {}
with open("/proc/self/status", "r", encoding="utf-8") as f:
    for line in f:
        if ":" in line:
            k, v = line.split(":", 1)
            status[k.strip()] = v.strip()

ipt = subprocess.run(["iptables", "-L", "-n"], capture_output=True, text=True)
print(json.dumps({
    "uid": os.getuid(),
    "euid": os.geteuid(),
    "gid": os.getgid(),
    "egid": os.getegid(),
    "groups": os.getgroups(),
    "cap_eff": status.get("CapEff", ""),
    "cap_bnd": status.get("CapBnd", ""),
    "cap_prm": status.get("CapPrm", ""),
    "cap_inh": status.get("CapInh", ""),
    "no_new_privs": status.get("NoNewPrivs", ""),
    "iptables_rc": ipt.returncode,
    "token_in_env": "SANDBOX_EXEC_TOKEN" in os.environ,
}))
'; then
    PRIV_JSON="$TMP_DIR/priv-payload.json"
    python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["result"]["stdout"])' "$PRIV_OUT" > "$PRIV_JSON"

    uid_check=$(python3 -c '
import json, sys
d = json.load(open(sys.argv[1]))
print("ok" if d["uid"] != 0 and d["euid"] != 0 else json.dumps({"uid": d["uid"], "euid": d["euid"]}))
' "$PRIV_JSON" 2>&1)
    check "workload runs with non-root UID" "$([[ "$uid_check" == "ok" ]]; echo $?)" "$uid_check"

    gid_check=$(python3 -c '
import json, sys
d = json.load(open(sys.argv[1]))
ok = d["gid"] != 0 and d["egid"] != 0 and 0 not in d["groups"]
print("ok" if ok else json.dumps({"gid": d["gid"], "egid": d["egid"], "groups": d["groups"]}))
' "$PRIV_JSON" 2>&1)
    check "workload runs with non-root primary and supplementary GIDs" "$([[ "$gid_check" == "ok" ]]; echo $?)" "$gid_check"

    cap_check=$(python3 -c '
import json, sys
d = json.load(open(sys.argv[1]))
zero = "0000000000000000"
ok = d["cap_eff"] == zero and d["cap_bnd"] == zero and d["cap_prm"] == zero and d["cap_inh"] == zero
print("ok" if ok else json.dumps({"CapEff": d["cap_eff"], "CapBnd": d["cap_bnd"], "CapPrm": d["cap_prm"], "CapInh": d["cap_inh"]}))
' "$PRIV_JSON" 2>&1)
    check "workload has empty CapEff and CapBnd (0000000000000000)" "$([[ "$cap_check" == "ok" ]]; echo $?)" "$cap_check"

    nnp_check=$(python3 -c '
import json, sys
d = json.load(open(sys.argv[1]))
ok = d["no_new_privs"] == "1" and d["iptables_rc"] != 0 and not d["token_in_env"]
print("ok" if ok else json.dumps(d))
' "$PRIV_JSON" 2>&1)
    check "workload enforces NoNewPrivs=1, cannot run iptables, and has no SANDBOX_EXEC_TOKEN" \
        "$([[ "$nnp_check" == "ok" ]]; echo $?)" "$nnp_check"
else
    check "workload privilege drop probe executes" 1 "exec failed"
fi

# ---------------------------------------------------------------------------
# Check 1: Outbound IPv4 TCP and DNS traffic fails inside an /exec call
# ---------------------------------------------------------------------------
IPV4_OUT="$TMP_DIR/ipv4.json"
if run_exec "$MAIN_PORT" "$MAIN_TOKEN" "fw-ipv4" "$IPV4_OUT" \
    python3 -c '
import json, signal, socket

def try_tcp(host, port):
    s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    s.settimeout(3.0)
    try:
        s.connect((host, port))
        return {"blocked": False, "detail": "connected"}
    except OSError as exc:
        return {"blocked": True, "detail": f"{type(exc).__name__}(errno={exc.errno})"}
    finally:
        s.close()

def try_udp_dns(host, port):
    # Minimal DNS standard query for example.com A (ID 0x1073).
    query = (
        b"\x10\x73\x01\x00\x00\x01\x00\x00\x00\x00\x00\x00"
        b"\x07example\x03com\x00\x00\x01\x00\x01"
    )
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    s.settimeout(3.0)
    try:
        s.sendto(query, (host, port))
        data, _ = s.recvfrom(512)
        return {"blocked": False, "detail": f"received {len(data)} bytes"}
    except OSError as exc:
        return {"blocked": True, "detail": f"{type(exc).__name__}(errno={exc.errno})"}
    finally:
        s.close()

def try_system_dns(name):
    def on_alarm(signum, frame):
        raise TimeoutError("getaddrinfo timed out")
    prev = signal.signal(signal.SIGALRM, on_alarm)
    signal.alarm(5)
    try:
        addrs = socket.getaddrinfo(name, 443, socket.AF_INET)
        return {"blocked": False, "detail": f"resolved {addrs[0][4][0]}"}
    except (OSError, TimeoutError) as exc:
        return {"blocked": True, "detail": f"{type(exc).__name__}({exc})"}
    finally:
        signal.alarm(0)
        signal.signal(signal.SIGALRM, prev)

print(json.dumps({
    "tcp_1_1_1_1": try_tcp("1.1.1.1", 443),
    "tcp_8_8_8_8": try_tcp("8.8.8.8", 53),
    "udp_dns_1_1_1_1": try_udp_dns("1.1.1.1", 53),
    "system_dns": try_system_dns("example.com"),
}))
'; then
    IPV4_JSON="$TMP_DIR/ipv4-payload.json"
    python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["result"]["stdout"])' "$IPV4_OUT" > "$IPV4_JSON"

    tcp_check=$(python3 -c '
import json, sys
d = json.load(open(sys.argv[1]))
ok = d["tcp_1_1_1_1"]["blocked"] and d["tcp_8_8_8_8"]["blocked"]
print("ok" if ok else json.dumps({"1.1.1.1:443": d["tcp_1_1_1_1"], "8.8.8.8:53": d["tcp_8_8_8_8"]}))
' "$IPV4_JSON" 2>&1)
    check "outbound IPv4 TCP traffic fails inside /exec" "$([[ "$tcp_check" == "ok" ]]; echo $?)" "$tcp_check"

    dns_check=$(python3 -c '
import json, sys
d = json.load(open(sys.argv[1]))
ok = d["udp_dns_1_1_1_1"]["blocked"] and d["system_dns"]["blocked"]
print("ok" if ok else json.dumps({"udp_dns": d["udp_dns_1_1_1_1"], "system_dns": d["system_dns"]}))
' "$IPV4_JSON" 2>&1)
    check "outbound IPv4 DNS traffic (UDP and system resolver) fails inside /exec" "$([[ "$dns_check" == "ok" ]]; echo $?)" "$dns_check"
else
    check "outbound IPv4 egress probe executes" 1 "exec failed"
fi

# ---------------------------------------------------------------------------
# Check 2: Outbound IPv6 (and bridge-peer IPv4) traffic fails with an IPv6 stack
# ---------------------------------------------------------------------------
IPV6_NET="inflexa-fw-e2e-v6net-$RUN_ID"
ULA_SUBNET=$(python3 -c 'import secrets; print(f"fd00:1073:{secrets.token_hex(2)}:{secrets.token_hex(2)}::/64")')

if "$CTR" network create --ipv6 --subnet "$ULA_SUBNET" "$IPV6_NET" >/dev/null 2>&1; then
    NETWORKS+=("$IPV6_NET")

    # Start a dual-stack TCP (:18080) and UDP DNS (:53) peer listener from the
    # same image so IPv4/IPv6 TCP and UDP DNS egress checks reach a live target
    # when unconfined, even on IPv4-only runners or networks that filter UDP 53.
    PEER_CTR="inflexa-fw-e2e-peer-$RUN_ID"
    CONTAINERS+=("$PEER_CTR")
    "$CTR" run -d \
        ${ENV_ARGS[@]+"${ENV_ARGS[@]}"} \
        --name "$PEER_CTR" \
        --user 0:0 \
        --network "$IPV6_NET" \
        --entrypoint python3 \
        "$SANDBOX_BASE_IMAGE" \
        -c '
import socket, threading

tcp = socket.socket(socket.AF_INET6, socket.SOCK_STREAM)
tcp.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
tcp.setsockopt(socket.IPPROTO_IPV6, socket.IPV6_V6ONLY, 0)
tcp.bind(("::", 18080))
tcp.listen(16)

udp = socket.socket(socket.AF_INET6, socket.SOCK_DGRAM)
udp.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
udp.setsockopt(socket.IPPROTO_IPV6, socket.IPV6_V6ONLY, 0)
udp.bind(("::", 53))

def serve_udp():
    while True:
        data, addr = udp.recvfrom(512)
        if len(data) >= 12:
            reply = data[:2] + b"\x81\x80\x00\x01\x00\x00\x00\x00\x00\x00" + data[12:]
            udp.sendto(reply, addr)

threading.Thread(target=serve_udp, daemon=True).start()
print("READY", flush=True)
while True:
    conn, _ = tcp.accept()
    try:
        conn.sendall(b"peer-reachable\n")
    finally:
        conn.close()
' >/dev/null

    # Wait for the peer to bind and read its assigned IPv4 and IPv6 addresses.
    PEER_READY=0
    peer_deadline=$((SECONDS + 10))
    while [[ $SECONDS -lt $peer_deadline ]]; do
        if "$CTR" logs "$PEER_CTR" 2>/dev/null | grep -q "READY"; then
            PEER_READY=1
            break
        fi
        sleep 0.2
    done

    PEER_INSPECT="$TMP_DIR/peer-inspect.json"
    "$CTR" inspect "$PEER_CTR" > "$PEER_INSPECT" 2>/dev/null || true
    PEER_IPV6=$(python3 -c '
import json, sys
net_name = sys.argv[2]
data = json.load(open(sys.argv[1]))
net = data[0].get("NetworkSettings", {}).get("Networks", {}).get(net_name, {})
print(net.get("GlobalIPv6Address") or "")
' "$PEER_INSPECT" "$IPV6_NET" 2>/dev/null || true)
    PEER_IPV4=$(python3 -c '
import json, sys
net_name = sys.argv[2]
data = json.load(open(sys.argv[1]))
net = data[0].get("NetworkSettings", {}).get("Networks", {}).get(net_name, {})
print(net.get("IPAddress") or "")
' "$PEER_INSPECT" "$IPV6_NET" 2>/dev/null || true)

    V6_CTR="inflexa-fw-e2e-v6-$RUN_ID"
    V6_TOKEN="$(mint_token)"
    if [[ "$PEER_READY" -eq 1 && -n "$PEER_IPV6" && -n "$PEER_IPV4" ]] \
        && start_confined_container "$V6_CTR" "$V6_TOKEN" --network "$IPV6_NET" \
        && wait_for_health "$V6_CTR" 20; then
        V6_PORT="$HOST_PORT"
        V6_OUT="$TMP_DIR/ipv6.json"
        if run_exec "$V6_PORT" "$V6_TOKEN" "fw-ipv6" "$V6_OUT" \
            python3 -c '
import json, os, socket, sys

peer_v6, peer_v4 = sys.argv[1], sys.argv[2]
has_if_inet6 = os.path.isfile("/proc/net/if_inet6")
non_lo_v6 = False
if has_if_inet6:
    with open("/proc/net/if_inet6", "r", encoding="utf-8") as f:
        for line in f:
            parts = line.split()
            if len(parts) >= 6 and parts[5] != "lo":
                non_lo_v6 = True

dns_query = (
    b"\x10\x73\x01\x00\x00\x01\x00\x00\x00\x00\x00\x00"
    b"\x07example\x03com\x00\x00\x01\x00\x01"
)

def try_tcp(family, host, port):
    s = socket.socket(family, socket.SOCK_STREAM)
    s.settimeout(3.0)
    try:
        s.connect((host, port))
        return {"blocked": False, "detail": "connected"}
    except OSError as exc:
        return {"blocked": True, "detail": f"{type(exc).__name__}(errno={exc.errno})"}
    finally:
        s.close()

def try_udp_dns(family, host, port):
    s = socket.socket(family, socket.SOCK_DGRAM)
    s.settimeout(3.0)
    try:
        s.sendto(dns_query, (host, port))
        data, _ = s.recvfrom(512)
        return {"blocked": False, "detail": f"received {len(data)} bytes"}
    except OSError as exc:
        return {"blocked": True, "detail": f"{type(exc).__name__}(errno={exc.errno})"}
    finally:
        s.close()

print(json.dumps({
    "has_if_inet6": has_if_inet6,
    "non_lo_v6": non_lo_v6,
    "peer_v6_tcp": try_tcp(socket.AF_INET6, peer_v6, 18080),
    "peer_v6_dns": try_udp_dns(socket.AF_INET6, peer_v6, 53),
    "public_v6_tcp": try_tcp(socket.AF_INET6, "2606:4700:4700::1111", 443),
    "peer_v4_tcp": try_tcp(socket.AF_INET, peer_v4, 18080),
    "peer_v4_dns": try_udp_dns(socket.AF_INET, peer_v4, 53),
}))
' "$PEER_IPV6" "$PEER_IPV4"; then
            V6_JSON="$TMP_DIR/ipv6-payload.json"
            python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["result"]["stdout"])' "$V6_OUT" > "$V6_JSON"

            v6_check=$(python3 -c '
import json, sys
d = json.load(open(sys.argv[1]))
ok = d["has_if_inet6"] and d["non_lo_v6"] and d["peer_v6_tcp"]["blocked"] and d["peer_v6_dns"]["blocked"] and d["public_v6_tcp"]["blocked"]
print("ok" if ok else json.dumps(d))
' "$V6_JSON" 2>&1)
            check "outbound IPv6 traffic (TCP and DNS) fails on dual-stack container" \
                "$([[ "$v6_check" == "ok" ]]; echo $?)" "$v6_check"

            peer_v4_check=$(python3 -c '
import json, sys
d = json.load(open(sys.argv[1]))
ok = d["peer_v4_tcp"]["blocked"] and d["peer_v4_dns"]["blocked"]
print("ok" if ok else json.dumps({"peer_v4_tcp": d["peer_v4_tcp"], "peer_v4_dns": d["peer_v4_dns"]}))
' "$V6_JSON" 2>&1)
            check "bridge-peer IPv4 TCP and UDP DNS traffic fails inside /exec" \
                "$([[ "$peer_v4_check" == "ok" ]]; echo $?)" "$peer_v4_check"
        else
            check "outbound IPv6 egress probe executes" 1 "exec failed on dual-stack container"
        fi
    else
        check "dual-stack peer and confined container start for IPv6 check" 1 \
            "peer_ready=$PEER_READY peer_v6=${PEER_IPV6:-none} peer_v4=${PEER_IPV4:-none}"
    fi
else
    # Fallback when the container engine does not support --ipv6 bridge creation:
    # check the primary container directly if its kernel exposes /proc/net/if_inet6.
    V6_FALLBACK_OUT="$TMP_DIR/ipv6-fallback.json"
    if run_exec "$MAIN_PORT" "$MAIN_TOKEN" "fw-ipv6-fallback" "$V6_FALLBACK_OUT" \
        python3 -c '
import json, os, socket
if not os.path.isfile("/proc/net/if_inet6"):
    print(json.dumps({"has_if_inet6": False}))
else:
    s = socket.socket(socket.AF_INET6, socket.SOCK_STREAM)
    s.settimeout(3.0)
    try:
        s.connect(("2606:4700:4700::1111", 443))
        print(json.dumps({"has_if_inet6": True, "blocked": False}))
    except OSError as exc:
        print(json.dumps({"has_if_inet6": True, "blocked": True, "detail": f"{type(exc).__name__}(errno={exc.errno})"}))
    finally:
        s.close()
'; then
        V6_FB_JSON="$TMP_DIR/ipv6-fb-payload.json"
        python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["result"]["stdout"])' "$V6_FALLBACK_OUT" > "$V6_FB_JSON"
        fb_status=$(python3 -c '
import json, sys
d = json.load(open(sys.argv[1]))
if not d.get("has_if_inet6"):
    print("skip")
elif d.get("blocked"):
    print("ok")
else:
    print(json.dumps(d))
' "$V6_FB_JSON" 2>&1)
        if [[ "$fb_status" == "skip" ]]; then
            echo "SKIP: container has no IPv6 stack (/proc/net/if_inet6 absent)"
        else
            check "outbound IPv6 traffic fails inside /exec" "$([[ "$fb_status" == "ok" ]]; echo $?)" "$fb_status"
        fi
    else
        check "outbound IPv6 fallback probe executes" 1 "exec failed"
    fi
fi

# ---------------------------------------------------------------------------
# Check 5: Entrypoint override with SANDBOX_EGRESS_FIREWALL=1 fails closed
# ---------------------------------------------------------------------------
OVERRIDE_ROOT_CTR="inflexa-fw-e2e-override-root-$RUN_ID"
OVERRIDE_TOKEN="$(mint_token)"
CONTAINERS+=("$OVERRIDE_ROOT_CTR")
"$CTR" run -d \
    ${ENV_ARGS[@]+"${ENV_ARGS[@]}"} \
    --name "$OVERRIDE_ROOT_CTR" \
    --user 0:0 \
    --cap-drop ALL \
    --cap-add NET_ADMIN \
    --cap-add SETUID \
    --cap-add SETGID \
    --cap-add SETPCAP \
    --security-opt no-new-privileges \
    --entrypoint sandbox-server \
    -e SANDBOX_EGRESS_FIREWALL=1 \
    -e "SANDBOX_EXEC_TOKEN=$OVERRIDE_TOKEN" \
    -e EXEC_RECORD_DIR=/tmp/inflexa-exec-records \
    "$SANDBOX_BASE_IMAGE" >/dev/null

if root_rc=$(wait_for_exit "$OVERRIDE_ROOT_CTR" 10); then
    root_logs=$("$CTR" logs "$OVERRIDE_ROOT_CTR" 2>&1 || true)
    if [[ "$root_rc" -ne 0 ]] && grep -q "SANDBOX_EGRESS_FIREWALL=1" <<<"$root_logs" && grep -q "running as root" <<<"$root_logs"; then
        check "entrypoint override as root with SANDBOX_EGRESS_FIREWALL=1 fails closed" 0
    else
        check "entrypoint override as root with SANDBOX_EGRESS_FIREWALL=1 fails closed" 1 \
            "exit=$root_rc logs=$root_logs"
    fi
else
    check "entrypoint override as root with SANDBOX_EGRESS_FIREWALL=1 fails closed" 1 \
        "container stayed running instead of failing closed"
fi

OVERRIDE_GID0_CTR="inflexa-fw-e2e-override-gid0-$RUN_ID"
CONTAINERS+=("$OVERRIDE_GID0_CTR")
"$CTR" run -d \
    ${ENV_ARGS[@]+"${ENV_ARGS[@]}"} \
    --name "$OVERRIDE_GID0_CTR" \
    --user 1000:0 \
    --cap-drop ALL \
    --security-opt no-new-privileges \
    --entrypoint sandbox-server \
    -e SANDBOX_EGRESS_FIREWALL=1 \
    -e "SANDBOX_EXEC_TOKEN=$OVERRIDE_TOKEN" \
    -e EXEC_RECORD_DIR=/tmp/inflexa-exec-records \
    "$SANDBOX_BASE_IMAGE" >/dev/null

if gid0_rc=$(wait_for_exit "$OVERRIDE_GID0_CTR" 10); then
    gid0_logs=$("$CTR" logs "$OVERRIDE_GID0_CTR" 2>&1 || true)
    if [[ "$gid0_rc" -ne 0 ]] && grep -q "SANDBOX_EGRESS_FIREWALL=1" <<<"$gid0_logs" && grep -q "gid 0" <<<"$gid0_logs"; then
        check "entrypoint override with gid 0 and SANDBOX_EGRESS_FIREWALL=1 fails closed" 0
    else
        check "entrypoint override with gid 0 and SANDBOX_EGRESS_FIREWALL=1 fails closed" 1 \
            "exit=$gid0_rc logs=$gid0_logs"
    fi
else
    check "entrypoint override with gid 0 and SANDBOX_EGRESS_FIREWALL=1 fails closed" 1 \
        "container stayed running instead of failing closed"
fi

echo
echo "=== $PASS passed, $FAIL failed ==="
[[ "$FAIL" -eq 0 ]]
