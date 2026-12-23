"""The one fetch of the keys that all callers share.

The property: a caller that goes away changes nothing for the others, whenever it goes away. The fetch runs to its end, and each other
caller gets what it gets when all callers stay.
"""

import asyncio
import json
import threading
import time
from http.server import BaseHTTPRequestHandler
from itertools import product
from typing import Any

import pytest

from data_reader.errors import ReadError
from data_reader.grant import Keys
from tests.client import Reader, until
from tests.host import Host, new_key, public, send

KEY = new_key()


async def outcome(keys: Keys, kid: str) -> str:
    try:
        return str((await keys.get(kid)).key_id)
    except ReadError as error:
        return error.code


@pytest.mark.parametrize(("ticks", "gone"), list(product(range(6), [(0,), (1,), (0, 1), (0, 1, 2)])))
@pytest.mark.parametrize("works", [True, False])
def test_callers_that_go_away(monkeypatch: pytest.MonkeyPatch, ticks: int, gone: tuple[int, ...], works: bool) -> None:
    clock, fetches, complaints = [1000.0], [], []
    monkeypatch.setattr(time, "monotonic", lambda: clock[0])

    async def story() -> tuple[list[str], str]:
        asyncio.get_running_loop().set_exception_handler(lambda _, context: complaints.append(context))
        go = asyncio.Event()

        async def fetch() -> Any:
            fetches.append(1)
            await go.wait()
            if not works:
                raise OSError
            return {"keys": [public(KEY, "a")]}

        keys = Keys(fetch)
        callers = [asyncio.create_task(outcome(keys, "a")) for _ in range(3)]
        for _ in range(ticks):
            await asyncio.sleep(0)
        for at in gone:
            callers[at].cancel()
        stayed = [caller for at, caller in enumerate(callers) if at not in gone]
        late = asyncio.create_task(outcome(keys, "a"))
        for _ in range(3):
            await asyncio.sleep(0)
        go.set()
        return [await caller for caller in stayed], await late

    expected = "a" if works else "busy"
    assert asyncio.run(story()) == ([expected] * (3 - len(gone)), expected)
    assert len(fetches) == 1
    assert complaints == []


def test_an_unknown_key_beside_a_fetch_is_not_invalid() -> None:
    """The host can publish a key after the fetch started, thus only the caller that started it knows that the key is not there."""

    async def fetch() -> Any:
        await asyncio.sleep(0.01)
        return {"keys": [public(KEY, "a")]}

    async def together() -> list[str]:
        keys = Keys(fetch)
        return list(await asyncio.gather(outcome(keys, "b"), outcome(keys, "b"), outcome(keys, "a")))

    assert asyncio.run(together()) == ["grant_invalid", "busy", "a"]


def test_a_stranger_that_hangs_up_does_not_stop_a_reader(host: Host) -> None:
    asked, gone = [], threading.Event()

    def slow_keys(handler: BaseHTTPRequestHandler) -> bool:
        if "/keys" not in handler.path:
            return False
        asked.append(1)
        assert gone.wait(10)
        send(handler, 200, json.dumps({"keys": host.keys}).encode())
        return True

    host.fault = slow_keys
    reader = Reader(f"{host.url}/files/keys")
    try:
        reader.hang_up(host.sign({}, kid="nobody"), after=lambda: until(lambda: bool(asked)))
        assert reader.line(0)["result"] == "client_gone"
        gone.set()
        assert reader.read(host.grant("by_cell.h5ad"), "facts").status == 200
        assert len(asked) == 1
    finally:
        reader.close()
