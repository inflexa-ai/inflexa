"""The process that decodes one file for one read. It asks for bytes over one socket, and the lock takes every other way away."""

import dataclasses
import json
import os
import re
import resource
import socket
import struct
from collections.abc import Callable, Sequence
from itertools import accumulate, pairwise
from typing import Any

from data_reader.errors import ReadError
from data_reader.limits import ANSWER_BYTES, DECODER_MEMORY, SHARED_CODE
from data_reader.lock import bound, keep_only, lock, refused
from data_reader.remote import Remote, write_all
from data_reader.report import Report
from data_reader.request import Kind, Read

# The names that R gives to its files.
_R_NAMES = (".rds", ".rdata", ".rda")
# A format that is a folder has one of these names for its first file: a slide of 3DHISTECH, a matrix of 10x, or a Zarr root.
_SLIDE_NAME = ".mrxs"
_MATRIX_NAME = re.compile(r"(.*)matrix\.mtx(?:\.gz)?", re.IGNORECASE | re.DOTALL)
_ZARR_ROOTS = ("zarr.json", ".zgroup", ".zmetadata")
# The letter between the columns of a text file, by the end of its name.
DELIMITERS = {"csv": ",", "tsv": "\t", "tab": "\t", "txt": "\t", "maf": "\t"}
_INDEX_ENDINGS = (".bai", ".csi", ".tbi")
_TABLE_NAMES = re.compile(r"(?:barcodes|features|genes)\.tsv(?:\.gz)?", re.IGNORECASE)


def is_named_r(path: str) -> bool:
    return path.casefold().endswith(_R_NAMES)


def delimiter_of(path: str) -> str | None:
    """The letter between the columns of a text file. No first byte tells that a file is one, thus only its name does."""
    return DELIMITERS.get(path.casefold().removesuffix(".gz").rpartition(".")[2])


def is_named_scan(path: str) -> bool:
    return delimiter_of(path) is not None or path.casefold().endswith(".parquet")


def is_named_slide(path: str) -> bool:
    return path.casefold().endswith(_SLIDE_NAME)


def is_named_matrix(path: str) -> bool:
    return _MATRIX_NAME.fullmatch(path) is not None


def is_named_zarr(path: str) -> bool:
    name = path.rsplit("/", 1)[-1].casefold()
    return name in _ZARR_ROOTS


def has_index(paths: Sequence[str]) -> bool:
    return len(paths) == 2 and paths[1].casefold().endswith(_INDEX_ENDINGS)


def members(paths: Sequence[str], kind: Kind) -> list[int]:
    """The places of the files that a read can need beside the first one: all of a slide and of a volume with its mask, the index of a
    genome file, and the two tables of a matrix of 10x. Only the content tells a series of slices, thus the facts can need each file."""
    others = range(1, len(paths))
    if matrix := _MATRIX_NAME.fullmatch(paths[0]):
        # The names of one sample have the same text in front.
        return [at for at in others if paths[at].startswith(matrix[1]) and _TABLE_NAMES.fullmatch(paths[at], len(matrix[1]))]
    if kind in ("volume", "slice", "facts") or is_named_slide(paths[0]) or is_named_zarr(paths[0]):
        return list(others)
    return [1] if kind in ("coverage", "variants") and has_index(paths) else []


def read_file(channel: socket.socket, files: Sequence[tuple[str, int]], read: Read, memory: int, locked: bool) -> None:
    """`files` has the path and the size of each file that this decoder can read. Their bytes come as if they were one file."""
    # The service imports this module too, and it needs none of the libraries that decode.
    from data_reader.viewers import answer_of

    report = Report()
    paths, sizes = zip(*files, strict=True)
    ends = list(accumulate(sizes))
    folder = list(zip(paths, pairwise([0, *ends]), strict=True)) if len(paths) > 1 else []

    def answer() -> bytes:
        remote = Remote(0, ends[-1])
        try:
            body = answer_of(remote, paths[0], read, report, folder)
        except Exception:
            if remote.error:
                raise remote.error from None
            raise
        # A library can take a failed read for the end of the file, and give less than the file has.
        if remote.error:
            raise remote.error
        if len(body) > ANSWER_BYTES:
            raise ReadError("too-large", "answer_size")
        return body

    _run(channel, answer, report, memory, locked)


def check_lock(channel: socket.socket) -> None:
    """Take the lock, and try what it must refuse. The service starts only after this check."""

    def answer() -> bytes:
        rules = lock()
        try:
            rules.load()
        except OSError:
            if refused():
                return b"refused"
            raise
        attempts: list[Callable[[], Any]] = [lambda: os.open("/etc/passwd", os.O_RDONLY), socket.socket, os.fork]
        for attempt in attempts:
            try:
                attempt()
            except PermissionError:
                continue
            raise ReadError("unsupported", "crash")
        return b"locked"

    _run(channel, answer, Report(), DECODER_MEMORY, False)


def _run(channel: socket.socket, answer: Callable[[], bytes], report: Report, memory: int, locked: bool) -> None:
    keep_only(channel.detach())
    bound(memory + SHARED_CODE)
    if locked:
        lock().load()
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
