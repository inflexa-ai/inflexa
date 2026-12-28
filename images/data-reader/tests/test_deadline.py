"""No byte of an answer leaves after the end of its grant, and no request goes to a storage after it.

The clock stands still in these tests, and it jumps to the end of the grant at one named moment of a read.
"""

import asyncio
import json
import socket
import threading
import time
from collections.abc import AsyncIterator, Awaitable, Callable, Iterator
from contextlib import asynccontextmanager
from dataclasses import dataclass, field
from http.server import BaseHTTPRequestHandler
from pathlib import Path
from typing import Any

import pytest
from aiohttp import web
from yarl import URL

from data_reader import service, storage
from data_reader.limits import ANSWER_BYTES, ANSWER_PIECE_BYTES
from data_reader.room import Room
from tests.host import Host, network_address, send

LEFT = 3
SMALL_BUFFER = 1 << 11


@dataclass
class Scene:
    """The host of the grants and the storage are two servers, thus the first request to the storage needs a new connection."""

    patch: pytest.MonkeyPatch
    host: Host
    storage: Host
    now: float = 1_798_000_000.0
    ended: bool = False
    # The length of each piece of the answer that the reader sent.
    pieces: list[int] = field(default_factory=list)
    requests_at_the_end: int = 0

    def end(self) -> None:
        if not self.ended:
            self.ended, self.requests_at_the_end = True, len(self.storage.requests)
            self.now += LEFT

    def grant(self) -> str:
        now = int(self.now)
        claims = {"aud": "data-reader", "iat": now - 300 + LEFT, "exp": now + LEFT, "files": [self.storage.file("by_cell.h5ad")]}
        return self.host.sign(claims)


@pytest.fixture
def scene(monkeypatch: pytest.MonkeyPatch, host: Host, files: Path) -> Iterator[Scene]:
    other = Host(files)
    other.url = other.url.replace("127.0.0.1", network_address())
    scene = Scene(monkeypatch, host, other)
    monkeypatch.setattr(time, "time", lambda: scene.now)
    monkeypatch.setattr(time, "monotonic", lambda: scene.now)
    write = web.StreamResponse.write

    async def counted(self: web.StreamResponse, data: Any) -> None:
        assert not scene.ended
        scene.pieces.append(len(data))
        await write(self, data)

    monkeypatch.setattr(web.StreamResponse, "write", counted)
    yield scene
    other.close()


async def asked(
    scene: Scene, before_the_answer: Callable[[], Awaitable[None]] | None = None, name: str = "X_umap"
) -> tuple[int, bytes, bool]:
    """One read of a map over a connection with small buffers: the status, the body, and whether the body is whole."""
    server, client = socket.create_server(("127.0.0.1", 0)), socket.socket()
    server.setsockopt(socket.SOL_SOCKET, socket.SO_SNDBUF, SMALL_BUFFER)
    client.setsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF, SMALL_BUFFER)
    runner = web.AppRunner(
        service.application(URL(f"{scene.host.url}/keys"), frozenset(), True), handler_cancellation=True, access_log=None
    )
    await runner.setup()
    await web.SockSite(runner, server).start()
    client.connect(server.getsockname())
    reader, writer = await asyncio.open_connection(sock=client)
    body = json.dumps({"grant": scene.grant(), "limit": 500, "read": {"kind": "map", "map": name}}).encode()
    head = f"POST /read HTTP/1.1\r\nHost: a\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: {len(body)}\r\n\r\n"
    writer.write(head.encode() + body)
    if before_the_answer:
        await before_the_answer()
    got = b""
    try:
        while piece := await reader.read(SMALL_BUFFER):
            got += piece
    except ConnectionResetError:
        pass
    writer.close()
    await runner.cleanup()
    fields, _, content = got.partition(b"\r\n\r\n")
    lengths = [int(line.split(b":")[1]) for line in fields.split(b"\r\n") if line.lower().startswith(b"content-length:")]
    return int(fields.split()[1]) if fields else 0, content, lengths == [len(content)]


def result(capsys: pytest.CaptureFixture[str]) -> str:
    return str(json.loads(capsys.readouterr().out.splitlines()[-1])["result"])


def while_it_connects(scene: Scene) -> None:
    make = storage._socket

    def made(networks: Any, address: tuple[Any, ...]) -> socket.socket:
        if address[4][1] == URL(scene.storage.url).port:
            scene.end()
        return make(networks, address)

    scene.patch.setattr(storage, "_socket", made)


def before_the_last_range_arrives(scene: Scene) -> None:
    asyncio.run(asked(scene))
    all_requests = 2 * len(scene.storage.requests)

    def late(_: BaseHTTPRequestHandler) -> bool:
        if len(scene.storage.requests) == all_requests:
            scene.end()
        return False

    scene.storage.fault = late


def before_a_new_try(scene: Scene) -> None:
    def failed(handler: BaseHTTPRequestHandler) -> bool:
        scene.end()
        send(handler, 503, b"")
        return True

    scene.storage.fault = failed


def when_the_decoder_is_ready(scene: Scene) -> None:
    run = service._run

    async def ready(*asked: Any) -> Any:
        answer = await run(*asked)
        scene.end()
        return answer

    scene.patch.setattr(service, "_run", ready)


MOMENTS = [while_it_connects, before_the_last_range_arrives, before_a_new_try, when_the_decoder_is_ready]


def test_a_read_in_time(scene: Scene, capsys: pytest.CaptureFixture[str]) -> None:
    status, body, whole = asyncio.run(asked(scene))
    assert (status, whole, result(capsys)) == (200, True, "ok")
    assert len(body) > 4000


@pytest.mark.parametrize("moment", MOMENTS)
def test_the_grant_ends_before_the_answer(scene: Scene, capsys: pytest.CaptureFixture[str], moment: Callable[[Scene], None]) -> None:
    moment(scene)
    status, body, _ = asyncio.run(asked(scene))
    assert scene.ended
    assert (status, body, result(capsys)) == (401, b'{"error": "grant_expired"}', "grant_expired")
    assert len(scene.storage.requests) == scene.requests_at_the_end


@pytest.mark.parametrize(("late", "expected"), [(False, (404, b'{"error": "not_found"}')), (True, (401, b'{"error": "grant_expired"}'))])
def test_a_refusal_after_the_end_tells_nothing_of_the_file(scene: Scene, late: bool, expected: tuple[int, bytes]) -> None:
    run = service._run

    async def ready(*asked: Any) -> Any:
        answer = await run(*asked)
        if late:
            scene.end()
        return answer

    scene.patch.setattr(service, "_run", ready)
    status, body, _ = asyncio.run(asked(scene, name="X_other"))
    assert (status, body) == expected


def test_the_grant_ends_while_the_read_waits_for_a_place(scene: Scene, capsys: pytest.CaptureFixture[str]) -> None:
    waits = threading.Event()

    class Full(Room):
        @asynccontextmanager
        async def place(self, decoder_memory: int) -> AsyncIterator[None]:
            waits.set()
            await asyncio.Event().wait()
            yield

    scene.patch.setattr(service, "Room", Full)

    async def end() -> None:
        await asyncio.to_thread(waits.wait)
        scene.end()

    status, body, _ = asyncio.run(asked(scene, end))
    assert (status, body, result(capsys)) == (401, b'{"error": "grant_expired"}', "grant_expired")
    assert scene.storage.requests == []


async def large(*_: Any) -> tuple[dict[str, Any], bytes]:
    return {}, b"x" * ANSWER_BYTES


def test_a_large_answer_in_time(scene: Scene, capsys: pytest.CaptureFixture[str]) -> None:
    scene.patch.setattr(service, "_run", large)
    status, body, whole = asyncio.run(asked(scene))
    assert (status, body == b"x" * ANSWER_BYTES, whole, result(capsys)) == (200, True, True, "ok")


def test_the_grant_ends_between_two_pieces_of_the_answer(scene: Scene, capsys: pytest.CaptureFixture[str]) -> None:
    write = web.StreamResponse.write

    async def last(self: web.StreamResponse, data: Any) -> None:
        await write(self, data)
        scene.end()

    scene.patch.setattr(service, "_run", large)
    scene.patch.setattr(web.StreamResponse, "write", last)
    _, body, whole = asyncio.run(asked(scene))
    assert (whole, len(scene.pieces), result(capsys)) == (False, 1, "grant_expired")
    assert len(body) < ANSWER_BYTES / 10


def test_the_grant_ends_while_the_client_does_not_read(scene: Scene, capsys: pytest.CaptureFixture[str]) -> None:
    """What waits in the reader at the end never leaves, for a last piece of each kind of length."""
    send, waited = service._send, []
    connections: list[asyncio.Transport] = []

    async def watched(request: web.Request, *more: Any) -> Any:
        assert request.transport
        connections.append(request.transport)
        return await send(request, *more)

    async def end() -> None:
        sent = -1
        while sent != len(scene.pieces) or not scene.pieces:
            sent = len(scene.pieces)
            await asyncio.to_thread(time.sleep, 0.2)
        waited.append(connections[-1].get_write_buffer_size())
        scene.end()

    scene.patch.setattr(service, "_send", watched)
    start = scene.now
    for size in (*(pieces * ANSWER_PIECE_BYTES + 60_000 for pieces in range(5)), ANSWER_BYTES):
        scene.now, scene.ended = start, False
        scene.pieces.clear()
        answer = b"x" * size
        scene.patch.setattr(service, "_run", lambda *_, answer=answer: asyncio.sleep(0, ({}, answer)))
        _, body, whole = asyncio.run(asked(scene, end))
        log = json.loads(capsys.readouterr().out.splitlines()[-1])
        if waited[-1]:
            assert (whole, log["result"]) == (False, "grant_expired"), size
            assert len(body) <= sum(scene.pieces) - waited[-1], size
        else:
            assert (whole, log["result"]) == (True, "ok"), size
        assert log["answer_bytes"] <= len(body), size
    assert waited[-1] > 0
    assert any(waited[:-1])
