"""What a decoder can reach when a hostile file controls it, and what it can do to the other reads."""

import errno
import http.client
import json
import subprocess
import sys
import time
from collections.abc import Iterator
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any

import pytest

from data_reader.limits import DECODER_MEMORY, READ_SECONDS, READS_AT_ONCE, SHARED_CODE
from tests.client import Reader, until
from tests.host import Host, new_key, public
from tests.hostile_reader import REACHES
from tests.study import CELLS

JSON = {"Content-Type": "application/json"}


@pytest.fixture(scope="module")
def hostile(host: Host) -> Iterator[Reader]:
    reader = Reader(f"{host.url}/keys", "tests.hostile_reader")
    yield reader
    reader.close()


def attempt(hostile: Reader, host: Host, name: str, grant: str = "") -> tuple[int, str]:
    """What the decoder answered, or the error of the read."""
    grant = grant or host.grant("large.bin" if name in ("too many bytes", "stall") else "by_cell.h5ad")
    connection = http.client.HTTPConnection("127.0.0.1", hostile.port, timeout=30)
    connection.request("POST", "/read", json.dumps({"grant": grant, "limit": 1, "read": {"kind": "column", "column": name}}), JSON)
    answer = connection.getresponse()
    body = answer.read()
    connection.close()
    return answer.status, body.decode() if answer.status == 200 else json.loads(body)["error"]


@pytest.mark.parametrize("name", ["file", "folder", "connection", "program", "exec", "process", "signal", "executable memory"])
def test_the_lock_refuses(hostile: Reader, host: Host, name: str) -> None:
    assert attempt(hostile, host, name) == (200, "refused")


@pytest.mark.parametrize("way", REACHES)
def test_the_lock_keeps_a_decoder_out_of_the_service(hostile: Reader, unlocked: Reader, host: Host, way: str) -> None:
    assert attempt(hostile, host, way) == (200, "refused")
    # A platform can also refuse the way to another process, but not the way of a process to itself. Thus this refusal is of the lock.
    assert attempt(hostile, host, f"{way}, itself") == (200, "refused")
    assert attempt(unlocked, host, f"{way}, itself") == (200, "reached")


def test_a_decoder_has_no_environment_of_the_service(hostile: Reader, host: Host) -> None:
    status, names = attempt(hostile, host, "environment")
    # Python sets LC_CTYPE itself.
    assert (status, set(names.split()) - {"LC_CTYPE"}) == (200, {"OPENBLAS_NUM_THREADS", "MALLOC_ARENA_MAX"})


def test_a_decoder_can_start_a_thread(hostile: Reader, host: Host) -> None:
    assert attempt(hostile, host, "thread") == (200, "a thread ran")


@pytest.mark.parametrize(
    ("name", "error"),
    [
        ("large answer", "unsupported"),
        ("false report", "unsupported"),
        ("false kinds", "unsupported"),
        ("no report", "unsupported"),
        ("deep report", "unsupported"),
        ("range outside", "unsupported"),
        ("too many ranges", "unsupported"),
        ("too many bytes", "too-large"),
    ],
)
def test_the_service_does_not_trust_a_decoder(hostile: Reader, host: Host, files: Path, name: str, error: str) -> None:
    with (files / "large.bin").open("wb") as large:
        large.truncate(1 << 30)
    assert attempt(hostile, host, name) == (422, error)


def test_no_text_of_a_decoder_goes_into_the_log(hostile: Reader, host: Host) -> None:
    before = hostile.next_line()
    attempt(hostile, host, "false text")
    attempt(hostile, host, "false report")
    attempt(hostile, host, "false counts")
    lines = [hostile.line(before + at) for at in range(3)]
    assert "secret" not in json.dumps(lines)
    assert [line["result"] for line in lines] == ["ok", "unsupported", "ok"]
    assert [lines[2][name] for name in ("cells", "shown", "memory_bytes")] == [None, None, None]


def test_hostile_files_do_not_stop_a_good_one(hostile: Reader, host: Host) -> None:
    grant = host.grant("by_cell.h5ad")
    with ThreadPoolExecutor(8) as pool:
        bad = {name: pool.submit(attempt, hostile, host, name) for name in ("crash", "loop", "memory")}
        assert hostile.read(grant, "facts").json["cells"] == CELLS
        assert not bad["loop"].done()
        results = {name: answer.result() for name, answer in bad.items()}
    assert results == {"crash": (422, "unsupported"), "loop": (422, "too-large"), "memory": (422, "too-large")}


def test_more_reads_than_places(hostile: Reader, host: Host) -> None:
    grant = host.grant("by_cell.h5ad")
    with ThreadPoolExecutor(READS_AT_ONCE) as pool:
        before = hostile.next_line()
        loops = [pool.submit(attempt, hostile, host, "loop") for _ in range(READS_AT_ONCE)]
        until(lambda: decoders(hostile) == READS_AT_ONCE)
        busy = hostile.read(grant, "facts")
        assert (busy.refusal, busy.headers["Retry-After"]) == ((503, "busy"), "1")
        assert hostile.line(before)["reason"] == "places"
        assert [loop.result() for loop in loops] == [(422, "too-large")] * READS_AT_ONCE
    assert hostile.read(grant, "facts").status == 200


def test_a_storage_that_is_too_slow(hostile: Reader, host: Host) -> None:
    def slow(_: object) -> bool:
        time.sleep(2)
        return False

    host.fault = slow
    assert hostile.read(host.grant("by_cell.h5ad"), "facts").refusal == (502, "storage_failed")


def test_a_decoder_that_does_not_read_is_not_a_failure_of_the_storage(hostile: Reader, host: Host, files: Path) -> None:
    with (files / "large.bin").open("wb") as large:
        large.truncate(1 << 30)
    at = hostile.next_line()
    assert attempt(hostile, host, "stall") == (422, "too-large")
    line = hostile.line(at)
    assert line["reason"] == "time"
    assert line["storage_ms"] < line["decoder_ms"]


@pytest.mark.parametrize(
    ("name", "named"), [("cut.H5AD", "h5ad"), ("cut.h5", "10x"), ("cut.tif", "tiff"), ("cut.raw", "thermo-raw"), ("cut", None)]
)
def test_the_line_of_a_read_that_ends_by_its_bound_names_the_format(
    hostile: Reader, host: Host, files: Path, name: str, named: str | None
) -> None:
    (files / name).write_bytes(b"x")
    at = hostile.next_line()
    assert attempt(hostile, host, "loop", host.grant(name)) == (422, "too-large")
    line = hostile.line(at)
    assert (line["format"], line["result"], line["reason"]) == (named, "too-large", "time")


def test_a_new_key_after_the_wait(hostile: Reader, host: Host) -> None:
    keys, second = [*host.keys], new_key()
    now = int(time.time())
    claims = {"aud": "data-reader", "iat": now, "exp": now + 300, "files": [host.file("by_cell.h5ad")]}
    try:
        host.keys.append(public(second, "second"))
        until(lambda: hostile.read(host.sign(claims, kid="second", key=second), "facts").status == 200)
    finally:
        host.keys = keys


def test_no_decoder_is_left(hostile: Reader, host: Host) -> None:
    """The process of an endless loop is gone after its answer."""
    for name in ("loop", "crash"):
        attempt(hostile, host, name)
    until(lambda: decoders(hostile) == 0)


def decoders(reader: Reader) -> int:
    """The children of the process that starts the decoders."""
    count = 0
    for path in Path("/proc").glob("[0-9]*"):
        try:
            stat = (path / "stat").read_text().rpartition(")")[2].split()
            parent = (Path("/proc") / stat[1] / "stat").read_text().rpartition(")")[2].split()
        except OSError:
            continue
        count += int(parent[1]) == reader.process.pid
    return count


def test_a_client_that_goes_away_ends_the_read(reader: Reader, host: Host) -> None:
    before, waiting = reader.next_line(), len(host.requests)

    def slow(_: object) -> bool:
        time.sleep(1)
        return False

    host.fault = slow
    connection = http.client.HTTPConnection("127.0.0.1", reader.port)
    connection.request("POST", "/read", json.dumps({"grant": host.grant("by_cell.h5ad"), "limit": 1, "read": {"kind": "facts"}}), JSON)
    until(lambda: len(host.requests) > waiting)
    connection.close()
    assert reader.line(before)["result"] == "client_gone"
    until(lambda: decoders(reader) == 0)
    assert len(host.requests) == waiting + 1


@pytest.fixture(scope="module")
def unlocked(host: Host) -> Iterator[Reader]:
    reader = Reader(f"{host.url}/keys", "tests.other_platform", ANSWER=str(errno.EPERM))
    yield reader
    reader.close()


def test_a_platform_that_refuses_the_lock_still_reads(unlocked: Reader, reader: Reader, host: Host) -> None:
    grant = host.grant("by_cell.h5ad")
    reads: list[tuple[str, dict[str, Any]]] = [("facts", {}), ("map", {"map": "X_umap"}), ("column", {"column": "cell_type"})]
    for kind, asked in reads:
        there, here = unlocked.read(grant, kind, **asked), reader.read(grant, kind, **asked)
        assert (there.status, there.json) == (200, here.json)
        assert all((there.arrays[name] == values).all() for name, values in here.arrays.items())


def test_a_decoder_without_the_lock_keeps_its_bounds(unlocked: Reader, host: Host) -> None:
    assert attempt(unlocked, host, "file") == (200, "done")  # There is no lock.
    assert attempt(unlocked, host, "limits") == (200, str([DECODER_MEMORY + SHARED_CODE, READ_SECONDS]))
    assert attempt(unlocked, host, "memory") == (422, "too-large")
    assert attempt(unlocked, host, "loop") == (422, "too-large")
    names = attempt(unlocked, host, "environment")[1].split()
    assert set(names) - {"LC_CTYPE"} == {"OPENBLAS_NUM_THREADS", "MALLOC_ARENA_MAX"}


# Without `seccomp`, the library loads the lock with `prctl`.
@pytest.mark.parametrize(("calls", "lines"), [("prctl seccomp", 1), ("prctl", 1), ("seccomp", 0), ("", 0)])
def test_the_log_says_one_time_that_there_is_no_lock(capfd: pytest.CaptureFixture[str], host: Host, calls: str, lines: int) -> None:
    reader = Reader(f"{host.url}/keys", "tests.other_platform", ANSWER=str(errno.EPERM), CALLS=calls)
    try:
        for _ in range(2):
            assert reader.read(host.grant("by_cell.h5ad"), "facts").status == 200
        assert attempt(reader, host, "file") == (200, "done" if lines else "refused")
    finally:
        reader.close()
    assert capfd.readouterr().err.count("without the lock") == lines


@pytest.mark.parametrize("answer", [0, errno.ENOMEM])
def test_the_service_does_not_start_with_a_lock_that_does_not_hold_or_fails(answer: int) -> None:
    settings = {"GRANT_KEYS_URL": "http://127.0.0.1:1/keys", "ANSWER": str(answer)}
    ended = subprocess.run([sys.executable, "-m", "tests.other_platform"], env=settings, capture_output=True, text=True, timeout=10)
    assert ended.returncode == 1
    assert "its lock does not hold" in ended.stderr


@pytest.mark.parametrize(
    ("lock", "told"),
    [("required", "The platform refuses the lock (seccomp), and LOCK requires it."), ("yes", "LOCK is not `required`.")],
)
def test_the_service_does_not_start_without_the_lock_that_its_host_requires(lock: str, told: str) -> None:
    settings = {"GRANT_KEYS_URL": "http://127.0.0.1:1/keys", "ANSWER": str(errno.EPERM), "LOCK": lock}
    ended = subprocess.run([sys.executable, "-m", "tests.other_platform"], env=settings, capture_output=True, text=True, timeout=10)
    assert (ended.returncode, ended.stdout) == (1, "")
    assert told in ended.stderr


def test_the_service_starts_with_the_lock_that_its_host_requires(host: Host) -> None:
    reader = Reader(f"{host.url}/keys", "tests.hostile_reader", LOCK="required")
    try:
        assert attempt(reader, host, "file") == (200, "refused")
    finally:
        reader.close()
