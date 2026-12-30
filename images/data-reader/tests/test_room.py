"""The memory of a read comes from the name of its file, and the reads that run at the same time fit the machine."""

import asyncio
import gzip
import http.client
import json
import struct
import subprocess
import sys
import time
from collections.abc import Callable, Iterator
from pathlib import Path
from typing import Any

import pytest

from data_reader import room, service
from data_reader.errors import ReadError
from data_reader.limits import DECODER_MEMORY, GIB, LARGE_DECODER_MEMORY, MIB, READ_BYTES, READ_SECONDS, READS_AT_ONCE
from data_reader.r import CHAR, HAS_ATTRIBUTES, HAS_TAG, INTEGER, NOTHING, PAIRS, REAL, SYMBOL
from data_reader.room import Room, machine_memory
from tests.client import Reader, until
from tests.host import Host
from tests.test_isolation import attempt, decoders

SMALL, LARGE = DECODER_MEMORY, LARGE_DECODER_MEMORY
R_FILES = Path(__file__).parent / "r"


class Queue:
    """Reads that arrive at a machine. Each one runs until the test ends it."""

    def __init__(self, memory: int) -> None:
        self.room = Room(memory)
        self.running: list[str] = []
        self.refused: list[str] = []
        self._ends: dict[str, asyncio.Event] = {}
        self._tasks: dict[str, asyncio.Task[None]] = {}

    async def arrive(self, name: str, memory: int) -> None:
        self._ends[name] = asyncio.Event()
        self._tasks[name] = asyncio.create_task(self._read(name, memory))
        await settled()

    async def _read(self, name: str, memory: int) -> None:
        try:
            async with self.room.place(memory):
                self.running.append(name)
                try:
                    await self._ends[name].wait()
                finally:
                    self.running.remove(name)
        except ReadError as error:
            self.refused.append(f"{name}: {error.code}")

    async def end(self, name: str) -> None:
        self._ends[name].set()
        await self._tasks[name]
        await settled()

    async def leave(self, name: str) -> None:
        self._tasks[name].cancel()
        await asyncio.gather(self._tasks[name], return_exceptions=True)
        await settled()


async def settled() -> None:
    for _ in range(10):
        await asyncio.sleep(0)


def test_a_read_of_r_waits_and_ends_no_other_read() -> None:
    async def scene() -> None:
        queue = Queue(5 * GIB)  # room for four small reads
        for name in ("a", "b", "c"):
            await queue.arrive(name, SMALL)
        await queue.arrive("r", LARGE)
        assert queue.running == ["a", "b", "c"]
        await queue.end("a")
        assert queue.running == ["b", "c"]
        await queue.end("b")
        assert queue.running == ["c", "r"]
        assert queue.refused == []

    asyncio.run(scene())


def test_small_reads_do_not_pass_a_waiting_read() -> None:
    async def scene() -> None:
        queue = Queue(5 * GIB)
        for name, memory in (("a", SMALL), ("b", SMALL), ("r", LARGE), ("c", SMALL), ("d", SMALL)):
            await queue.arrive(name, memory)
        assert queue.running == ["a", "b"]
        await queue.end("a")
        assert queue.running == ["b", "r"]
        await queue.end("b")
        assert queue.running == ["r", "c"]

    asyncio.run(scene())


@pytest.mark.parametrize("who", ["the first", "the second"])
def test_a_waiting_read_that_goes_away_holds_nothing(who: str) -> None:
    async def scene() -> None:
        queue = Queue(4 * GIB)
        await queue.arrive("a", LARGE)
        await queue.arrive("the first", LARGE)
        await queue.arrive("the second", LARGE)
        await queue.leave(who)
        assert queue.running == ["a"]
        await queue.leave("a")
        assert queue.running == [name for name in ("the first", "the second") if name != who]

    asyncio.run(scene())


def test_a_read_waits_for_a_bounded_time(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(room, "PLACE_SECONDS", 0.05)

    async def scene() -> None:
        queue = Queue(4 * GIB)
        await queue.arrive("a", LARGE)
        await queue.arrive("r", LARGE)
        await queue.arrive("b", SMALL)
        await asyncio.sleep(0.1)
        assert (queue.running, sorted(queue.refused)) == (["a"], ["b: busy", "r: busy"])
        await queue.end("a")
        await queue.arrive("c", LARGE)
        assert queue.running == ["c"]

    asyncio.run(scene())


@pytest.mark.parametrize(
    ("memory", "small", "large"), [(1 * GIB, 0, 0), (2 * GIB, 1, 1), (4 * GIB, 3, 1), (16 * GIB, 8, 4), (64 * GIB, 8, 8)]
)
def test_how_many_reads_a_machine_runs(memory: int, small: int, large: int) -> None:
    """The table of the README."""

    async def most(named_r: bool) -> int:
        queue = Queue(memory)
        for at in range(READS_AT_ONCE + 1):
            await queue.arrive(str(at), queue.room.memory_of(named_r))
        assert (len(queue.refused) > 0) == (not queue.running)
        return len(queue.running)

    assert (asyncio.run(most(False)), asyncio.run(most(True))) == (small, large)


@pytest.mark.parametrize(
    ("machine", "decoder"),
    [
        (1 * GIB, DECODER_MEMORY),
        (1664 * MIB, DECODER_MEMORY),
        (1665 * MIB, 1025 * MIB),
        (3008 * MIB, 2368 * MIB),
        (3711 * MIB, 3071 * MIB),
        (3712 * MIB, LARGE_DECODER_MEMORY),
        (64 * GIB, LARGE_DECODER_MEMORY),
    ],
)
def test_a_decoder_of_r_takes_what_the_machine_has(machine: int, decoder: int) -> None:
    place = Room(machine)
    assert (place.memory_of(True), place.memory_of(False)) == (decoder, DECODER_MEMORY)


@pytest.mark.parametrize(
    ("limits", "expected"),
    [(["max\n"], None), ([], None), ([f"{100 * MIB}\n"], 100 * MIB), ([f"{1 << 62}\n"], None), (["max\n", f"{200 * MIB}\n"], 200 * MIB)],
)
def test_the_memory_of_a_container(monkeypatch: pytest.MonkeyPatch, tmp_path: Path, limits: list[str], expected: int | None) -> None:
    monkeypatch.setattr(room, "_LIMITS", ())
    machine = machine_memory()
    assert machine > GIB
    paths = [tmp_path / str(at) for at in range(3)]
    for path, text in zip(paths, limits, strict=False):
        path.write_text(text)
    monkeypatch.setattr(room, "_LIMITS", paths)
    assert machine_memory() == (expected or machine)


@pytest.fixture(scope="module")
def names(host: Host) -> dict[str, str]:
    """Files whose name and content agree or do not agree."""
    contents = {
        "content_r.h5ad": R_FILES / "types.rds",
        "content_plain_r.h5ad": R_FILES / "types_plain.rds",
        "content_h5ad.rds": host.folder / "by_cell.h5ad",
        "upper.RDS": R_FILES / "types.rds",
        "study.rda": R_FILES / "tables.RData",
        "study.RData": R_FILES / "tables.RData",
    }
    for name, source in contents.items():
        (host.folder / name).write_bytes(source.read_bytes())
    return {name: host.grant(name) for name in contents}


@pytest.fixture(scope="module")
def small_machine(host: Host) -> Iterator[Reader]:
    reader = Reader(f"{host.url}/keys", "tests.hostile_reader", MACHINE_MEMORY=str(2 * GIB), READ_SECONDS=str(READ_SECONDS))
    yield reader
    reader.close()


@pytest.fixture(scope="module")
def large_machine(host: Host) -> Iterator[Reader]:
    reader = Reader(f"{host.url}/keys", "tests.hostile_reader", MACHINE_MEMORY=str(8 * GIB), READ_SECONDS=str(READ_SECONDS))
    yield reader
    reader.close()


def test_the_limit_of_the_process_is_a_limit_of_the_machine() -> None:
    program = """
import resource
from data_reader.room import machine_memory
resource.setrlimit(resource.RLIMIT_AS, (2 << 30, 2 << 30))
print(machine_memory())
"""
    assert int(subprocess.run([sys.executable, "-c", program], capture_output=True, check=True).stdout) <= 2 * GIB


@pytest.mark.parametrize(
    ("name", "expected"),
    [
        ("a/Study.RDS", "rds"),
        (".rda", "rdata"),
        ("a.ome.tif", "ome-tiff"),
        ("a.OME.TIFF", "ome-tiff"),
        ("a.tif", "tiff"),
        ("a.xlsx", "xlsx"),
        ("rds", None),
        ("a.bam", "bam"),
        ("rds/a.bin", None),
        ("a.parquet", "parquet"),
        ("a.csv", "csv"),
        ("gwas.TXT.gz", "csv"),
    ],
)
def test_the_format_of_a_name(name: str, expected: str | None) -> None:
    assert service._named_format(name) == expected


def test_a_machine_that_is_too_small_for_each_read(host: Host, names: dict[str, str]) -> None:
    reader, requests = Reader(f"{host.url}/keys", "tests.hostile_reader", MACHINE_MEMORY=str(1 * GIB)), len(host.requests)
    try:
        for grant, kind in ((names["upper.RDS"], "rds"), (names["study.rda"], "rdata"), (host.grant("by_cell.h5ad"), "h5ad")):
            assert reader.read(grant, "facts").refusal == (422, "too-large")
            reader.logged(format=kind, result="too-large", reason="address_space")
        assert len(host.requests) == requests
    finally:
        reader.close()


def test_a_file_of_r_opens_or_is_too_large_for_the_machine(
    small_machine: Reader, large_machine: Reader, host: Host, names: dict[str, str]
) -> None:
    """The machine of 2 GiB has 1.4 GiB for the decoder. The large file unpacks to 1.2 GiB, and the decoder itself takes 0.4 GiB."""
    write_large_matrix(host.folder / "large_matrix.rds", 1200 * MIB)
    grant = host.grant("large_matrix.rds")
    asked: dict[str, Any] = {"table": "", "columns": [1], "from": 0, "count": 2}
    small = small_machine.read(names["upper.RDS"], "facts")
    assert (small.status, small.json) == (200, large_machine.read(names["upper.RDS"], "facts").json)
    assert large_machine.read(grant, "rows", **asked).json["columns"] == [[1.5, 1.5]]
    at = small_machine.next_line()
    assert small_machine.read(grant, "rows", **asked).refusal == (422, "too-large")
    line = small_machine.line(at)
    assert (line["format"], line["reason"]) == ("rds", "address_space")
    assert small_machine.read(names["upper.RDS"], "facts").status == 200


def write_large_matrix(path: Path, size: int) -> None:
    """A matrix of R with two columns, and 1.5 in each place."""
    count = size // 8
    piece = struct.pack(">d", 1.5) * (MIB // 8)
    with gzip.open(path, "wb", compresslevel=1) as file:
        file.write(b"X\n" + struct.pack(">5i", 2, 0, 0, REAL | HAS_ATTRIBUTES, count))
        for _ in range(size // MIB):
            file.write(piece)
        name = struct.pack(">4i", PAIRS | HAS_TAG, SYMBOL, CHAR, 3) + b"dim"
        file.write(name + struct.pack(">4i", INTEGER, 2, count // 2, 2) + struct.pack(">i", NOTHING))


@pytest.mark.parametrize("name", ["content_r.h5ad", "content_plain_r.h5ad", "content_h5ad.rds"])
def test_the_name_and_the_content_do_not_agree(reader: Reader, names: dict[str, str], name: str) -> None:
    assert reader.read(names[name], "facts").refusal == (422, "unsupported")
    reader.logged(result="unsupported", reason="layout")


@pytest.mark.parametrize("name", ["content_h5ad.rds", "upper.RDS", "study.rda", "study.RData", "content_r.h5ad"])
def test_the_memory_comes_from_the_name(large_machine: Reader, host: Host, names: dict[str, str], name: str) -> None:
    """A decoder under the control of its file asks for 2 GiB."""
    expected = (422, "too-large") if name.endswith(".h5ad") else (200, str(2 * GIB))
    assert attempt(large_machine, host, "2 GiB", names[name]) == expected


def slow(_: object) -> bool:
    time.sleep(1)
    return False


@pytest.mark.parametrize(("column", "file", "fault"), [("loop", "by_cell.h5ad", None), ("cell_type", "by_cell_gzip.h5ad", slow)])
def test_a_client_that_goes_away_gives_its_place_back(
    small_machine: Reader, host: Host, column: str, file: str, fault: Callable[[object], bool] | None
) -> None:
    """The machine has room for one read. The read of the client that goes away would hold it for longer than the next one waits."""
    at, requests = small_machine.next_line(), len(host.requests)
    host.fault = fault
    running, waiting = (
        send_read(small_machine, host.grant(file), column),
        send_read_after(lambda: decoders(small_machine) == 1 and (fault is None or len(host.requests) > requests), small_machine, host),
    )
    waiting.close()
    assert small_machine.line(at)["result"] == "client_gone"
    assert decoders(small_machine) == 1
    host.fault = None
    running.close()
    assert small_machine.read(host.grant("by_cell.h5ad"), "facts").status == 200
    gone, last = small_machine.line(at + 1), small_machine.line(at + 2)
    assert (gone["result"], last["result"]) == ("client_gone", "ok")
    until(lambda: decoders(small_machine) == 0)


def send_read(reader: Reader, grant: str, column: str) -> http.client.HTTPConnection:
    """Send a read, and do not wait for its answer."""
    connection = http.client.HTTPConnection("127.0.0.1", reader.port, timeout=30)
    request = {"grant": grant, "limit": 1, "read": {"kind": "column", "column": column}}
    connection.request("POST", "/read", json.dumps(request), {"Content-Type": "application/json"})
    return connection


def send_read_after(ready: Callable[[], bool], reader: Reader, host: Host) -> http.client.HTTPConnection:
    until(ready)
    return send_read(reader, host.grant("by_cell.h5ad"), "cell_type")


def test_a_large_file_of_r_is_refused_before_its_first_byte(reader: Reader, host: Host) -> None:
    with (host.folder / "large.rds").open("wb") as large:
        large.truncate(READ_BYTES + 1)
    requests = len(host.requests)
    assert reader.read(host.grant("large.rds"), "facts").refusal == (422, "too-large")
    assert len(host.requests) == requests
    reader.logged(format="rds", result="too-large", needed_bytes=READ_BYTES + 1)
