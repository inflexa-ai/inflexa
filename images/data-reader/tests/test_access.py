"""The request, the grant, the keys, and the browser."""

import asyncio
import gzip
import http.client
import json
import socket
import subprocess
import sys
import time
from http.server import BaseHTTPRequestHandler
from pathlib import Path
from typing import Any

import jwt
import pytest

from data_reader.errors import ReadError
from data_reader.grant import Keys, check
from data_reader.limits import BODY_BYTES, GRANT_FILES, LARGE_BODIES, USUAL_BODY_BYTES
from tests.client import ORIGIN, Reader, until
from tests.host import Host, network_address, new_key, public, send

FIXTURES = Path(__file__).parent / "fixtures"


def test_the_shared_grant_of_a_host(monkeypatch: pytest.MonkeyPatch) -> None:
    """A host uses the same two files in its own tests. The grant is valid for 300 seconds from this time."""
    issued = 1_798_000_000

    async def fetch() -> Any:
        return json.loads((FIXTURES / "keys.json").read_text())

    def checked(now: float) -> Any:
        monkeypatch.setattr(time, "time", lambda: now)
        return asyncio.run(check((FIXTURES / "grant.jwt").read_text().strip(), Keys(fetch)))

    [entry, image] = checked(issued + 299).files
    assert (entry.path, entry.size, entry.headers) == ("slide.mrxs", 4096, {"If-Match": '"9b2c"'})
    assert entry.url == "https://storage.example/slide.mrxs?signature=a%2Fb%3D"
    assert (image.path, image.headers) == ("slide/Data0000.dat", {})
    with pytest.raises(ReadError) as error:
        checked(issued + 300)
    assert error.value.code == "grant_expired"


ADDRESSES = [
    "https://:@storage.example/a",
    "https://@storage.example/a",
    "https://user:word@storage.example/a",
    "https://storage.example:0/a",
    "https://storage.example:65536/a",
    "https://storage.example:-1/a",
    "https://storage.example/a#b",
    "https://storage.example/a#",
    "https://storage.example\\@other.example/a",
    "https:\\\\storage.example/a",
    "https:/storage.example/a",
    "https://?a",
    "https://[::1/a",
    "//storage.example/a",
    "ftp://storage.example/a",
    " https://storage.example/a",
    "https://storage.example/a\n",
    "https://störage.example/a",
    "",
]


def refused(reader: Reader, host: Host, grant: str) -> tuple[int, Any]:
    before = len(host.requests)
    answer = reader.read(grant, "facts")
    assert len(host.requests) == before, "the reader asked the storage"
    return answer.refusal


def test_a_grant_that_is_not_valid(reader: Reader, host: Host) -> None:
    now, file = int(time.time()), host.file("by_cell.h5ad")
    good = {"aud": "data-reader", "iat": now, "exp": now + 300, "files": [file]}
    assert reader.read(host.sign(good), "facts").status == 200
    header, claims, signature = host.sign(good).split(".")
    grants = {
        "empty": "",
        "no token": "a.b.c",
        "no signature": f"{header}.{claims}.",
        "another signature": f"{header}.{claims}.{signature[::-1]}",
        "another key": host.sign(good, key=new_key()),
        "no algorithm": jwt.encode(good, "", algorithm="none", headers={"kid": "first"}),
        "the public key as a secret": jwt.encode(good, "x" * 32, algorithm="HS256", headers={"kid": "first"}),
        "no kid": jwt.encode(good, host.key, algorithm="RS256"),
        "another service": host.sign({**good, "aud": "storage"}),
        "no service": host.sign({name: value for name, value in good.items() if name != "aud"}),
        "no end": host.sign({name: value for name, value in good.items() if name != "exp"}),
        "too long": host.sign({**good, "exp": now + 301}),
        "issued later": host.sign({**good, "iat": now + 100, "exp": now + 200}),
        "no file": host.sign({**good, "files": []}),
        "too many files": host.sign({**good, "files": [file] * (GRANT_FILES + 1)}),
        "a path outside": host.sign({**good, "files": [{**file, "path": "../by_cell.h5ad"}]}),
        "an absolute path": host.sign({**good, "files": [{**file, "path": "/by_cell.h5ad"}]}),
        "a local address": host.sign({**good, "files": [{**file, "url": "file:///etc/passwd"}]}),
        "a range of its own": host.sign({**good, "files": [{**file, "headers": {"range": "bytes=0-1"}}]}),
        "two headers in one": host.sign({**good, "files": [{**file, "headers": {"A": "b\r\nC: d"}}]}),
        "a name for a port": host.sign({**good, "files": [{**file, "url": "https://storage.example:port/a"}]}),
        "no name of the storage": host.sign({**good, "files": [{**file, "url": "https:///a"}]}),
        **{f"the address {url}": host.sign({**good, "files": [{**file, "url": url}]}) for url in ADDRESSES},
        "a user in the address": host.sign({**good, "files": [{**file, "url": "https://user@storage.example/a"}]}),
        "a space in the address": host.sign({**good, "files": [{**file, "url": "https://storage.example/a b"}]}),
        "a number for an address": host.sign({**good, "files": [{**file, "url": 1}]}),
        "a number for a path": host.sign({**good, "files": [{**file, "path": 1}]}),
        "a path of another system": host.sign({**good, "files": [{**file, "path": "a\\b"}]}),
        "a path with a line end": host.sign({**good, "files": [{**file, "path": "a\nb"}]}),
        "a list of headers": host.sign({**good, "files": [{**file, "headers": ["a"]}]}),
        "a number for a header": host.sign({**good, "files": [{**file, "headers": {"a": 1}}]}),
        "a header with no name": host.sign({**good, "files": [{**file, "headers": {"": "a"}}]}),
        "a name with a colon": host.sign({**good, "files": [{**file, "headers": {"a:b": "c"}}]}),
        "a header that is not ASCII": host.sign({**good, "files": [{**file, "headers": {"a": "é"}}]}),
        "a header of the connection": host.sign({**good, "files": [{**file, "headers": {"Transfer-Encoding": "chunked"}}]}),
        "a file that is a word": host.sign({**good, "files": ["by_cell.h5ad"]}),
        "a token that is no text": "\ud800",
        "no size": host.sign({**good, "files": [{**file, "size": None}]}),
        "files with no form": host.sign({**good, "files": "by_cell.h5ad"}),
    }
    assert {name: refused(reader, host, grant) for name, grant in grants.items()} == dict.fromkeys(grants, (401, "grant_invalid"))


@pytest.mark.parametrize(
    "name", ["cells\u00a0v2.h5ad", "Screen at 3.04\u202fPM.h5ad", "naïve Zellen, 結果 (2).h5ad", "👩\u200d🔬 #1?.h5ad", "a%2Fb & c+d.h5ad"]
)
def test_the_names_that_people_give_to_files(reader: Reader, host: Host, files: Path, name: str) -> None:
    (files / name).write_bytes((files / "by_cell.h5ad").read_bytes())
    assert reader.read(host.grant(name), "facts").status == 200


def test_an_expired_grant(reader: Reader, host: Host) -> None:
    now = int(time.time())
    assert refused(reader, host, host.grant("by_cell.h5ad", iat=now - 300, exp=now)) == (401, "grant_expired")


def test_a_grant_that_ends_while_the_reader_fetches_the_keys(monkeypatch: pytest.MonkeyPatch, host: Host) -> None:
    grant, now = host.grant("by_cell.h5ad"), time.time()

    async def fetch() -> Any:
        monkeypatch.setattr(time, "time", lambda: now + 301)
        return {"keys": host.keys}

    with pytest.raises(ReadError) as error:
        asyncio.run(check(grant, Keys(fetch)))
    assert error.value.code == "grant_expired"


def test_a_request_with_no_grant(reader: Reader) -> None:
    request = {name: value for name, value in GOOD.items() if name != "grant"}
    assert reader.post(json.dumps(request).encode()).refusal == (401, "grant_invalid")


def test_a_grant_of_200_files(reader: Reader, host: Host) -> None:
    assert reader.read(host.grant(*["by_cell.h5ad"] * GRANT_FILES), "facts").status == 200


def test_the_reader_fetches_a_new_key_but_not_too_often(host: Host) -> None:
    reader = Reader(f"{host.url}/keys")
    keys, fetched = [*host.keys], host.key_requests
    try:
        assert reader.read(host.grant("by_cell.h5ad"), "facts").status == 200
        assert host.key_requests == fetched + 1
        second = new_key()
        host.keys.append(public(second, "second"))
        now = int(time.time())
        claims = {"aud": "data-reader", "iat": now, "exp": now + 300, "files": [host.file("by_cell.h5ad")]}
        busy = reader.read(host.sign(claims, kid="second", key=second), "facts")
        assert busy.refusal == (503, "busy")
        assert 1 <= int(busy.headers["Retry-After"]) <= 10
        assert host.key_requests == fetched + 1
        assert reader.read(host.grant("by_cell.h5ad"), "facts").status == 200
    finally:
        host.keys = keys
        reader.close()


@pytest.mark.parametrize("url", ["keys", "ftp://host.example/keys", "https://host.example:port/keys", "https://", "http://a b/keys"])
def test_the_service_does_not_start_with_a_wrong_address_of_the_keys(url: str) -> None:
    ended = subprocess.run([sys.executable, "-m", "data_reader"], env={"GRANT_KEYS_URL": url}, capture_output=True, text=True, timeout=10)
    assert (ended.returncode, "GRANT_KEYS_URL" in ended.stderr) == (1, True)


@pytest.mark.parametrize("status", [203, 302])
def test_a_key_set_with_another_status(host: Host, status: int) -> None:
    def answer(handler: BaseHTTPRequestHandler) -> bool:
        send(handler, status, json.dumps({"keys": host.keys}).encode(), {"Location": f"{host.url}/keys"})
        return True

    host.fault = answer
    reader = Reader(f"{host.url}/files/keys")
    try:
        assert reader.read(host.grant("by_cell.h5ad"), "facts").refusal == (503, "busy")
    finally:
        reader.close()


def test_keys_after_the_wait_and_after_a_failure(monkeypatch: pytest.MonkeyPatch) -> None:
    key, clock = new_key(), [1000.0]
    sets: list[Any] = [
        OSError(),
        {"keys": [public(key, "a")]},
        {"keys": [public(key, "a"), public(key, "b")]},
        {"keys": [public(key, "b")]},
    ]
    monkeypatch.setattr(time, "monotonic", lambda: clock[0])

    async def fetch() -> Any:
        found = sets.pop(0)
        if isinstance(found, Exception):
            raise found
        return found

    async def outcome(keys: Keys, kid: str) -> str:
        try:
            return str((await keys.get(kid)).key_id)
        except ReadError as error:
            return error.code

    async def story() -> list[str]:
        keys, seen = Keys(fetch), []
        for wait, kid in ((0, "a"), (9, "a"), (1, "a"), (9, "b"), (1, "b"), (10, "c"), (0, "c"), (0, "a")):
            clock[0] += wait
            seen.append(await outcome(keys, kid))
        return seen

    assert asyncio.run(story()) == ["busy", "busy", "a", "busy", "b", "grant_invalid", "busy", "busy"]


def test_a_key_that_the_host_removed(monkeypatch: pytest.MonkeyPatch) -> None:
    keys_now, clock = {"keys": [public(new_key(), "a"), {**public(new_key(), "b"), "use": "enc"}]}, [1000.0]
    monkeypatch.setattr(time, "monotonic", lambda: clock[0])

    async def fetch() -> Any:
        return keys_now

    async def outcome(keys: Keys, kid: str) -> str:
        try:
            return str((await keys.get(kid)).key_id)
        except ReadError as error:
            return error.code

    async def story() -> list[str]:
        keys = Keys(fetch)
        seen = [await outcome(keys, "a"), await outcome(keys, "b")]
        keys_now["keys"] = [public(new_key(), "c")]
        clock[0] += 299
        seen.append(await outcome(keys, "a"))
        clock[0] += 1
        return [*seen, await outcome(keys, "a")]

    assert asyncio.run(story()) == ["a", "busy", "a", "grant_invalid"]


@pytest.mark.parametrize("wrong", [{"use": "enc"}, {"kty": "oct", "k": "AAAA"}])
def test_a_key_that_is_not_for_signatures(wrong: dict[str, str]) -> None:
    async def fetch() -> Any:
        return {"keys": [public(new_key(), "a"), {**public(new_key(), "b"), **wrong}]}

    async def story() -> None:
        with pytest.raises(ReadError) as error:
            await Keys(fetch).get("b")
        assert error.value.code == "grant_invalid"

    asyncio.run(story())


def test_a_failed_fetch_keeps_the_known_keys(monkeypatch: pytest.MonkeyPatch) -> None:
    """Anyone can send a key that nobody knows, and this must not stop the readers with a good grant."""
    sets: list[Any] = [{"keys": [public(new_key(), "a")]}]
    clock = [1000.0]
    monkeypatch.setattr(time, "monotonic", lambda: clock[0])

    async def fetch() -> Any:
        return sets.pop()

    async def story() -> None:
        keys = Keys(fetch)
        await keys.get("a")
        clock[0] += 20
        with pytest.raises(ReadError) as error:
            await keys.get("nobody")
        assert error.value.code == "busy"
        assert (await keys.get("a")).key_id == "a"
        clock[0] += 280
        with pytest.raises(ReadError) as error:
            await keys.get("a")
        assert error.value.code == "busy"

    asyncio.run(story())


@pytest.mark.parametrize("slow", [True, False])
def test_a_key_set_with_no_end(host: Host, slow: bool) -> None:
    sent = []

    def endless(handler: BaseHTTPRequestHandler) -> bool:
        handler.send_response(200)
        handler.send_header("Content-Length", str(1 << 30))
        handler.end_headers()
        try:
            while True:
                sent.append(handler.wfile.write(b" " if slow else bytes(1 << 20)))
                time.sleep(0.2 if slow else 0)
        except OSError:
            handler.close_connection = True
        return True

    host.fault = endless
    reader, started = Reader(f"{host.url}/files/keys"), time.monotonic()
    try:
        assert reader.read(host.grant("by_cell.h5ad"), "facts").refusal == (503, "busy")
        assert time.monotonic() - started < 9
        assert sum(sent) < 100 << 20
    finally:
        reader.close()


def test_reads_that_start_together_share_one_fetch_of_the_keys() -> None:
    fetched = []

    async def fetch() -> Any:
        fetched.append(1)
        await asyncio.sleep(0.01)
        return {"keys": [public(key, "a")]}

    async def together() -> list[Any]:
        keys = Keys(fetch)
        return await asyncio.gather(*(keys.get("a") for _ in range(5)))

    key = new_key()
    assert len(asyncio.run(together())) == 5
    assert len(fetched) == 1


GOOD: dict[str, Any] = {"grant": "g", "limit": 1, "read": {"kind": "facts"}}
REGION = {"map": "m", "x": [0, 1], "y": [0, 1]}


@pytest.mark.parametrize(
    "request_body",
    [
        b"",
        b"[]",
        b"\xff",
        b"[" * 100_000,
        b'{"grant": "g", "limit": 1, "read": {"kind": "facts"}, "region": {"map": "m", "x": [NaN, 1], "y": [0, 1]}}',
        *(
            json.dumps(body).encode()
            for body in (
                {**GOOD, "more": 1},
                {**GOOD, "grant": 1},
                {**GOOD, "limit": 0},
                {**GOOD, "limit": 500_001},
                {**GOOD, "limit": 1.5},
                {**GOOD, "limit": True},
                {**GOOD, "read": "facts"},
                {**GOOD, "read": {"kind": "file"}},
                {**GOOD, "read": {"kind": "map"}},
                {**GOOD, "read": {"kind": "map", "map": 1}},
                {**GOOD, "read": {"kind": "feature", "feature": "a"}},
                {**GOOD, "read": {"kind": "feature", "feature": "a", "part": -1}},
                {**GOOD, "read": {"kind": "feature", "feature": "a", "part": 16}},
                {**GOOD, "read": {"kind": "features", "text": ""}},
                {**GOOD, "read": {"kind": "features", "text": "a" * 201}},
                {**GOOD, "region": None},
                {**GOOD, "region": {**REGION, "x": [0]}},
                {**GOOD, "region": {**REGION, "x": [0, "1"]}},
                {**GOOD, "region": {**REGION, "x": [0, 10**400]}},
            )
        ),
    ],
)
def test_a_request_of_another_form(reader: Reader, request_body: bytes) -> None:
    assert reader.post(request_body).refusal == (400, "bad_request")


def test_a_part_that_the_file_does_not_have(reader: Reader, host: Host) -> None:
    assert reader.read(host.grant("by_cell.h5ad"), "feature", feature="CD3E", part=1).refusal == (400, "bad_request")


def test_a_request_that_a_browser_can_send_without_a_question(reader: Reader, host: Host) -> None:
    request = json.dumps({"grant": host.grant("by_cell.h5ad"), "limit": 1, "read": {"kind": "facts"}}).encode()
    for other in ("text/plain", "", "application/x-www-form-urlencoded", "multipart/form-data"):
        assert reader.post(request, {"Content-Type": other}).refusal == (400, "bad_request")
        assert reader.post(bytes(BODY_BYTES + 1), {"Content-Type": other}).refusal == (400, "bad_request")
    assert reader.post(request, {"Content-Type": "application/json; charset=utf-8"}).status == 200


def test_a_packed_request(reader: Reader) -> None:
    assert reader.post(gzip.compress(json.dumps(GOOD).encode()), {"Content-Encoding": "gzip"}).refusal == (400, "bad_request")


def test_the_largest_request(reader: Reader) -> None:
    request = json.dumps(GOOD).encode()
    assert reader.post(request.ljust(BODY_BYTES)).refusal == (401, "grant_invalid")
    assert reader.post(request.ljust(BODY_BYTES + 1)).refusal == (413, "bad_request")


def test_large_requests_that_do_not_end(reader: Reader, host: Host) -> None:
    """Nobody checked their sender, thus only a few are in memory, and the usual requests go on."""

    def started() -> http.client.HTTPConnection:
        connection = http.client.HTTPConnection("127.0.0.1", reader.port, timeout=30)
        connection.putrequest("POST", "/read")
        connection.putheader("Content-Type", "application/json")
        connection.putheader("Content-Length", str(USUAL_BODY_BYTES + 1))
        connection.endheaders(b"{")
        held.append(connection)
        return connection

    held: list[http.client.HTTPConnection] = []
    before = reader.next_line()
    try:
        for _ in range(LARGE_BODIES + 1):
            started()
        # The order of the connections is not known, and only one gets an answer.
        assert (reader.line(before)["result"], reader.line(before)["reason"]) == ("busy", "places")
        assert reader.read(host.grant("by_cell.h5ad"), "facts").status == 200
    finally:
        for one in held:
            one.close()
    large = json.dumps(GOOD).encode().ljust(USUAL_BODY_BYTES + 1)
    until(lambda: reader.post(large).refusal == (401, "grant_invalid"))


def test_the_browser_of_a_known_origin_can_call(reader: Reader) -> None:
    asked = reader.post(b"", {"Origin": ORIGIN, "Access-Control-Request-Method": "POST"}, method="OPTIONS")
    assert (asked.status, asked.headers["Access-Control-Allow-Origin"]) == (204, ORIGIN)
    assert (asked.headers["Access-Control-Allow-Methods"], asked.headers["Access-Control-Allow-Headers"]) == ("POST", "Content-Type")
    refusal = reader.post(b"", {"Origin": ORIGIN})
    assert refusal.headers["Access-Control-Allow-Origin"] == ORIGIN
    assert refusal.headers["Access-Control-Expose-Headers"] == "Retry-After"


def test_the_browser_of_another_origin_cannot_call(reader: Reader) -> None:
    for origin in ("https://other.example", "null", ORIGIN + ".other.example"):
        for method in ("OPTIONS", "POST"):
            answer = reader.post(b"", {"Origin": origin}, method=method)
            assert "Access-Control-Allow-Origin" not in answer.headers
            assert answer.headers["Vary"] == "Origin"


@pytest.mark.parametrize(("settings", "open_to_the_network"), [({}, True), ({"HOST": "127.0.0.1"}, False)])
def test_the_address_that_the_service_listens_on(
    monkeypatch: pytest.MonkeyPatch, host: Host, settings: dict[str, str], open_to_the_network: bool
) -> None:
    monkeypatch.delenv("HOST", raising=False)
    reader = Reader(f"{host.url}/keys", **settings)
    try:
        assert reader.read(host.grant("by_cell.h5ad"), "facts").status == 200
        with socket.socket() as probe:
            assert (probe.connect_ex((network_address(), reader.port)) == 0) == open_to_the_network
    finally:
        reader.close()


@pytest.mark.parametrize("address", ["", "localhost", "127.0.0.1:8080", "127.0.0.1,0.0.0.0", "::%1", "::1%lo"])
def test_an_address_to_listen_on_that_is_not_one(address: str) -> None:
    """An empty address opens each interface in the library, thus a variable that a host forgot must not start the service."""
    settings = {"GRANT_KEYS_URL": "http://127.0.0.1:1/keys", "HOST": address}
    ended = subprocess.run([sys.executable, "-m", "data_reader"], env=settings, capture_output=True, text=True, timeout=10)
    assert (ended.returncode, "HOST" in ended.stderr) == (1, True)
