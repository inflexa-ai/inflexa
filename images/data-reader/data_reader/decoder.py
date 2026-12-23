"""The process that decodes one file for one read. It has no file, no network, and no environment, and asks for bytes over one socket."""

import dataclasses
import json
import os
import resource
import socket
import struct
from collections.abc import Callable
from typing import Any

from data_reader.errors import ReadError
from data_reader.limits import ANSWER_BYTES, DECODER_MEMORY, R_DECODER_MEMORY
from data_reader.lock import keep_only, lock
from data_reader.remote import Remote, write_all
from data_reader.report import Report
from data_reader.request import Read

# The names that R gives to its files.
_R_NAMES = (".rds", ".rdata", ".rda")


def is_named_r(path: str) -> bool:
    return path.casefold().endswith(_R_NAMES)


def memory_of(named_r: bool) -> int:
    """The memory limit of a decoder. It comes from the name of the file, because the lock comes before the first byte."""
    return R_DECODER_MEMORY if named_r else DECODER_MEMORY


def read_file(channel: socket.socket, named_r: bool, size: int, read: Read) -> None:
    # The service imports this module too, and it needs none of the libraries that decode.
    from data_reader import cells_hdf5
    from data_reader.cells import Cells
    from data_reader.hdf5 import Hdf5
    from data_reader.r import is_r

    report = Report()

    def answer() -> bytes:
        remote = Remote(0, size)
        try:
            if is_r(remote.read(8)) != named_r or named_r:
                raise ReadError("unsupported", "layout")
            remote.seek(0)
            body = Cells(cells_hdf5.opened(Hdf5(remote)), report).answer(read)
        except Exception:
            if remote.error:
                raise remote.error from None
            raise
        if len(body) > ANSWER_BYTES:
            raise ReadError("too-large", "answer_size")
        return body

    _run(channel, answer, report, memory_of(named_r))


def check_lock(channel: socket.socket) -> None:
    """Try what the lock must refuse. The service starts only after this check."""

    def answer() -> bytes:
        attempts: list[Callable[[], Any]] = [lambda: os.open("/etc/passwd", os.O_RDONLY), socket.socket, os.fork]
        for attempt in attempts:
            try:
                attempt()
            except PermissionError:
                continue
            raise ReadError("unsupported", "crash")
        return b"locked"

    _run(channel, answer, Report(), DECODER_MEMORY)


def _run(channel: socket.socket, answer: Callable[[], bytes], report: Report, memory: int) -> None:
    keep_only(channel.detach())
    lock(memory)
    body, failure = b"", None
    try:
        body = answer()
    except ReadError as error:
        failure = error
    except MemoryError:
        failure = ReadError("too-large", "address_space")
    except Exception:
        # A library gives many kinds of errors for a broken file, and none of their texts may leave this process.
        failure = ReadError("unsupported", "decode")
    told = {
        **dataclasses.asdict(report),
        "error": failure and failure.code,
        "reason": failure and failure.reason,
        "needed": failure and failure.needed,
        "memory": resource.getrusage(resource.RUSAGE_SELF).ru_maxrss * 1024,
    }
    text = json.dumps(told).encode()
    write_all(0, struct.pack("<III", 0, len(text), len(body)) + text + body)
    os._exit(0)
