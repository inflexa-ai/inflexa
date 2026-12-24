"""The ranges of one version, and the log line of a read."""

import json
import re
from collections.abc import Callable
from http.server import BaseHTTPRequestHandler
from pathlib import Path

import pytest

from tests.client import Reader
from tests.host import Host, network_address, send

Fault = Callable[[BaseHTTPRequestHandler], bool]


def always(status: int, headers: dict[str, str] | None = None) -> Fault:
    def answer(handler: BaseHTTPRequestHandler) -> bool:
        send(handler, status, b"", headers)
        return True

    return answer


def once(fault: Fault) -> Fault:
    left = [fault]
    return lambda handler: bool(left) and left.pop()(handler)


def cut(handler: BaseHTTPRequestHandler) -> bool:
    """The connection ends in the middle of the answer."""
    start, end = map(int, re.findall(r"\d+", handler.headers["Range"]))
    handler.send_response(206)
    handler.send_header("Content-Range", f"bytes {start}-{end}/{handler.path and SIZE[0]}")
    handler.send_header("Content-Length", str(end - start + 1))
    handler.end_headers()
    handler.wfile.write(b"x")
    handler.close_connection = True
    return True


SIZE = [0]


def test_the_storage_gets_the_signed_request_and_a_range(reader: Reader, host: Host) -> None:
    before = len(host.requests)
    assert reader.read(host.grant("by_cell.h5ad"), "facts").status == 200
    path, headers = host.requests[before]
    assert path == "/files/by_cell.h5ad?signature=a%2Fb%3D"
    assert headers.pop("Range").startswith("bytes=0-")
    assert headers == {"Host": host.url.removeprefix("http://"), "If-Match": host.file("by_cell.h5ad")["headers"]["If-Match"]}


@pytest.mark.parametrize(
    "fault",
    [
        always(404),
        always(412),
        always(206, {"Content-Range": "bytes 0-99/100"}),
        always(416, {"Content-Range": "bytes */100"}),
    ],
)
def test_the_file_changed(reader: Reader, host: Host, fault: Fault) -> None:
    host.fault = fault
    before = len(host.requests)
    assert reader.read(host.grant("by_cell.h5ad"), "facts").refusal == (409, "file_changed")
    assert len(host.requests) == before + 1


def test_the_file_changes_during_a_read(reader: Reader, host: Host) -> None:
    before = len(host.requests)
    host.fault = lambda handler: len(host.requests) > before + 1 and always(412)(handler)
    assert reader.read(host.grant("by_cell.h5ad"), "map", map="X_umap").refusal == (409, "file_changed")


def test_the_storage_ignores_a_range(reader: Reader, host: Host) -> None:
    sent = []

    def whole(handler: BaseHTTPRequestHandler) -> bool:
        handler.send_response(200)
        handler.send_header("Content-Length", str(1 << 30))
        handler.end_headers()
        try:
            for _ in range(1 << 10):
                sent.append(handler.wfile.write(bytes(1 << 20)))
        except OSError:
            handler.close_connection = True
        return True

    host.fault = whole
    assert reader.read(host.grant("by_cell.h5ad"), "facts").refusal == (502, "storage_failed")
    assert len(sent) < 100


@pytest.mark.parametrize("status", [301, 302, 307, 400, 403])
def test_an_answer_that_a_new_try_does_not_change(reader: Reader, host: Host, status: int) -> None:
    host.fault = always(status, {"Location": f"{host.url}/files/dense.h5ad"})
    before = len(host.requests)
    assert reader.read(host.grant("by_cell.h5ad"), "facts").refusal == (502, "storage_failed")
    assert len(host.requests) == before + 1


@pytest.mark.parametrize("fault", [always(503), always(429), always(500), cut])
def test_one_failure_of_the_storage_is_repaired(reader: Reader, host: Host, files: Path, fault: Fault) -> None:
    SIZE[0] = (files / "by_cell.h5ad").stat().st_size
    host.fault = once(fault)
    assert reader.read(host.grant("by_cell.h5ad"), "facts").status == 200
    host.fault = fault
    before = len(host.requests)
    assert reader.read(host.grant("by_cell.h5ad"), "facts").refusal == (502, "storage_failed")
    assert len(host.requests) == before + 2


def test_a_storage_that_does_not_answer(reader: Reader, host: Host) -> None:
    at = len(reader.lines)
    grant = host.grant("by_cell.h5ad", files=[{**host.file("by_cell.h5ad"), "url": f"http://{network_address()}:9/file"}])
    assert reader.read(grant, "facts").refusal == (502, "storage_failed")
    assert reader.line(at)["reason"] == "storage"


def test_the_log_line_of_a_read(reader: Reader, host: Host) -> None:
    grant, at = host.grant("by_cell.h5ad"), reader.next_line()
    answer = reader.post(json.dumps({"grant": grant, "limit": 100, "read": {"kind": "map", "map": "X_umap"}}).encode())
    line = reader.line(at)
    measured = {
        name: line.pop(name) for name in ("storage_bytes", "storage_requests", "storage_ms", "decoder_ms", "total_ms", "memory_bytes")
    }
    assert line == {
        "kind": "map",
        "format": "h5ad",
        "layout": "by_cell",
        "cells": 700,
        "matching": 700,
        "shown": 100,
        "answer_bytes": int(answer.headers["Content-Length"]),
        "result": "ok",
        "reason": None,
        "needed_bytes": None,
    }
    assert measured["storage_requests"] >= 1 and measured["storage_bytes"] > 0 and measured["memory_bytes"] > 1 << 20
    assert measured["storage_ms"] + measured["decoder_ms"] <= measured["total_ms"] + 1


def test_the_log_holds_no_name_and_no_address(reader: Reader, host: Host) -> None:
    at, grant = reader.next_line(), host.grant("by_cell.h5ad")
    reader.read(grant, "column", column="cell_type")
    reader.read(grant, "feature", feature="CD3E", part=0)
    reader.read(grant, "features", text="secret text")
    reader.read(grant, "map", map="secret map")
    reader.read("secret grant", "facts")
    reader.post(b"secret body")
    lines = json.dumps([reader.line(at + i) for i in range(6)])
    for word in ("secret", "cell_type", "CD3E", "by_cell.h5ad", "127.0.0.1", grant):
        assert word not in lines
    assert [reader.line(at + i)["result"] for i in range(6)] == ["ok", "ok", "ok", "not_found", "grant_invalid", "bad_request"]
