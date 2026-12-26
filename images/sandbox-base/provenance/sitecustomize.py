"""
Provenance tracking for Python scripts in Inflexa sandbox containers.

Installs a CPython audit hook (PEP 578) that intercepts file open events
and reports reads, writes, and deletes within data directories to the
sandbox-server via a Unix domain socket.

The hook is C-level and cannot be removed once installed.

Loaded automatically by Python's site module when PYTHONPATH includes
the directory containing this file.
"""

import json
import os
import socket
import stat
import sys
import time
from collections.abc import Callable

PROV_SOCKET = os.environ.get("PROVENANCE_SOCKET", "")
DATA_PREFIXES = tuple(
    os.environ.get("PROVENANCE_DATA_PREFIXES", "/data/").split(":")
)
# Dedup by (path, op) — same file can be read AND written
_seen: set[tuple[str, str]] = set()
_DEDUP_CAP = 32768
_debug = os.environ.get("PROVENANCE_DEBUG") == "1"


def _send(path: str, op: str) -> bool:
    """Send a provenance datagram. A failure never reaches the workload."""
    if not PROV_SOCKET:
        return False
    try:
        s = socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM)
        s.sendto(
            json.dumps(
                {"t": time.time(), "p": path, "pid": os.getpid(),
                 "layer": "python", "op": op}
            ).encode(),
            PROV_SOCKET,
        )
        s.close()
        return True
    except Exception as e:
        if _debug:
            print(f"[provtrack-py] send failed: {e}", file=sys.stderr)
        return False


# CPython raises an audit event before the call that it names, thus each report
# first asks the kernel if the call can succeed.
def _can_open(path: str, access: int, makes: bool, exclusive: bool) -> bool:
    if access & os.W_OK and os.path.isdir(path):
        return False
    if exclusive and os.path.lexists(path):
        return False
    if os.path.exists(path):
        return os.access(path, access)
    # realpath, because an open makes the target of a link that has none.
    return makes and os.access(
        os.path.dirname(os.path.realpath(path)), os.W_OK | os.X_OK
    )


def _can_delete(path: str) -> bool:
    try:
        mode = os.lstat(path).st_mode
    except OSError:
        return False
    return not stat.S_ISDIR(mode) and os.access(
        os.path.dirname(path), os.W_OK | os.X_OK
    )


def _check_and_send(path: str, op: str, can_succeed: Callable[[str], bool]) -> None:
    """Resolve path, check prefix, dedup, and send."""
    abspath = os.path.abspath(path)
    if not any(abspath.startswith(prefix) for prefix in DATA_PREFIXES):
        return
    key = (abspath, op)
    # A refused path stays out of _seen, because a later call on it can succeed.
    if key in _seen or not can_succeed(abspath):
        return
    if _send(abspath, op) and len(_seen) < _DEDUP_CAP:
        _seen.add(key)


def _audit_hook(event: str, args: tuple) -> None:
    if event == "open":
        if not args or not isinstance(args[0], str):
            return
        path = args[0]

        # Classify by mode
        op = "read"  # default
        access = os.R_OK
        makes = exclusive = False
        if len(args) > 1 and isinstance(args[1], str):
            mode = args[1]
            if any(c in mode for c in ("w", "a", "x")):
                op = "write"
                makes = True
                exclusive = "x" in mode
                access = os.W_OK
            if "+" in mode:
                access = os.R_OK | os.W_OK
        elif len(args) > 2:
            # The event of os.open does not show its dir_fd, thus the folder of a
            # relative path is not known. The native hook reports that open.
            if not os.path.isabs(path):
                return
            # flags-based open (os.open)
            flags = args[2] if isinstance(args[2], int) else 0
            if flags & (os.O_WRONLY | os.O_RDWR | os.O_CREAT):
                op = "write"
            if flags & os.O_RDWR:
                access = os.R_OK | os.W_OK
            elif flags & os.O_WRONLY:
                access = os.W_OK
            makes = bool(flags & os.O_CREAT)
            exclusive = makes and bool(flags & os.O_EXCL)

        _check_and_send(path, op, lambda p: _can_open(p, access, makes, exclusive))

    elif event in ("os.remove", "os.unlink"):
        if args and isinstance(args[0], str):
            path = args[0]
            # The event gives -1 for a call with no dir_fd.
            dir_fd = args[1] if len(args) > 1 else -1
            if dir_fd >= 0:
                try:
                    path = os.path.join(os.readlink(f"/proc/self/fd/{dir_fd}"), path)
                except OSError:
                    return
            _check_and_send(path, "delete", _can_delete)


if PROV_SOCKET:
    sys.addaudithook(_audit_hook)
