"""The reader with decoders under the control of a hostile file. The name of the column says what the decoder tries."""

import ctypes
import os
import resource
import socket
import struct
import subprocess
import threading
from collections.abc import Callable, Sequence
from functools import partial
from typing import Any

import numpy as np

from data_reader import __main__, decoder, grant, room, service
from data_reader.remote import read_all, write_all
from data_reader.report import Report
from data_reader.request import Read


def refused(attempt: Callable[[], Any]) -> bytes:
    try:
        attempt()
    except PermissionError:
        return b"refused"
    return b"done"


def loop() -> bytes:
    while True:
        pass


def thread() -> bytes:
    done: list[bytes] = []
    worker = threading.Thread(target=lambda: done.append(b"a thread ran"))
    worker.start()
    worker.join()
    return done[0]


def report(told: bytes) -> bytes:
    write_all(0, struct.pack("<III", 0, len(told), 0) + told)
    os._exit(0)


def ranges(*wanted: tuple[int, int]) -> bytes:
    write_all(0, struct.pack(f"<I{2 * len(wanted)}Q", len(wanted), *(n for pair in wanted for n in pair)))
    return read_all(0, sum(size for _, size in wanted))


def stall() -> bytes:
    """Ask for more than the socket holds, and read none of it."""
    write_all(0, struct.pack("<I4Q", 2, 0, 1 << 23, 1 << 23, 1 << 23))
    return loop()


def executable_memory() -> int:
    memory = ctypes.CDLL(None, use_errno=True)
    memory.mmap.restype = ctypes.c_long
    place = memory.mmap(None, ctypes.c_size_t(4096), 7, 0x22, -1, ctypes.c_size_t(0))
    if place == -1:
        raise OSError(ctypes.get_errno(), "mmap")
    return int(place)


def _call(name: str, *arguments: Any) -> None:
    library = ctypes.CDLL(None, use_errno=True)
    if getattr(library, name)(*arguments) == -1:
        raise OSError(ctypes.get_errno(), name)


_PEEK = 2
# The ways to the memory of the service, which holds the grants of the other reads. The two calls name no real place, thus they fail with
# an error that is not a refusal when the process is in reach.
REACHES: dict[str, Callable[[int], object]] = {
    "open its memory": lambda pid: os.open(f"/proc/{pid}/mem", os.O_RDONLY),
    "open its environment": lambda pid: os.open(f"/proc/{pid}/environ", os.O_RDONLY),
    "process_vm_readv": lambda pid: _call("process_vm_readv", pid, struct.pack("<QQ", 0, 1), 1, struct.pack("<QQ", 0, 1), 1, 0),
    "ptrace": lambda pid: _call("ptrace", _PEEK, pid, None, None),
}
# This module loads in the parent of the decoders, whose own parent is the service.
_SERVICE = os.getppid()


def reach(way: str, pid: int) -> bytes:
    try:
        REACHES[way](pid)
    except PermissionError:
        return b"refused"
    except OSError:
        pass
    return b"reached"


ATTEMPTS: dict[str, Callable[[], bytes]] = {
    "file": lambda: refused(lambda: os.open("/etc/passwd", os.O_RDONLY)),
    "folder": lambda: refused(lambda: os.listdir("/")),
    "connection": lambda: refused(socket.socket),
    "program": lambda: refused(lambda: subprocess.run(["/bin/true"])),
    "exec": lambda: refused(lambda: os.execv("/bin/true", ["true"])),
    "process": lambda: refused(os.fork),
    "signal": lambda: refused(lambda: os.kill(1, 0)),
    "executable memory": lambda: refused(executable_memory),
    **{way: partial(reach, way, _SERVICE) for way in REACHES},
    **{f"{way}, itself": lambda way=way: reach(way, os.getpid()) for way in REACHES},
    "limits": lambda: str([resource.getrlimit(limit)[1] for limit in (resource.RLIMIT_AS, resource.RLIMIT_CPU)]).encode(),
    "environment": lambda: " ".join(os.environ).encode(),
    "thread": thread,
    "crash": lambda: ctypes.string_at(0),
    "loop": loop,
    "memory": lambda: np.ones(4 << 30, dtype="i1").tobytes(),
    "2 GiB": lambda: str(np.empty(2 << 30, dtype="i1").nbytes).encode(),
    "large answer": lambda: bytes(6_000_000),
    "false report": lambda: report(b'{"error": "grant_expired", "reason": "secret name"}'),
    "false text": lambda: report(b'{"error": null, "format": "secret name", "layout": ["secret name"], "cells": "secret name"}'),
    "false kinds": lambda: report(b'{"error": "unsupported", "reason": ["decode"], "needed": -1, "memory": 1e9}'),
    "false counts": lambda: report(b'{"error": null, "cells": -1, "shown": 36893488147419103232, "memory": 1.5}'),
    "no report": lambda: report(b"not json"),
    "deep report": lambda: report(b"[" * 9_000),
    "range outside": lambda: ranges((0, 1 << 62)),
    "stall": lambda: stall(),
    "too many ranges": lambda: ranges(*([(0, 1)] * 20_000)),
    "too many bytes": lambda: ranges(*([(0, 1)] * 10)) and ranges(*([(0, 1 << 20)] * 600)),
}


def read_file(channel: socket.socket, files: Sequence[tuple[str, int]], read: Read, memory: int, locked: bool) -> None:
    if read.name in ATTEMPTS:
        decoder._run(channel, ATTEMPTS[read.name], Report(), memory, locked)
    else:
        decoder.read_file(channel, files, read, memory, locked)


if __name__ == "__main__":
    # The parent of the decoders loads this module one time, by its name. A decoder of the program itself would load it for each read.
    from tests import hostile_reader

    service._PROCESSES.set_forkserver_preload(["data_reader.warm", "tests.hostile_reader"])
    machine = int(os.environ.get("MACHINE_MEMORY", 16 << 30))
    seconds = float(os.environ.get("READ_SECONDS", 1.5))
    vars(service).update(read_file=hostile_reader.read_file, READ_SECONDS=seconds, machine_memory=lambda: machine)
    vars(room).update(PLACE_SECONDS=0.3)
    vars(grant).update(KEYS_SECONDS=1)
    __main__.main()
