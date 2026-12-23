"""Which addresses of a storage the reader connects to.

The property: http goes only to loopback and to the private networks of IPv4, and https only to a server that proves its name. Thus no
request goes to an address where a cloud has the credentials of a machine, because such a service has no certificate and is in none of
these networks. The address of the socket decides, and not the text of the URL, thus a name that leads there changes nothing. The reader
follows no redirect (test_storage).
"""

import asyncio
import socket
import ssl
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import pytest
from cryptography import x509
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.serialization import Encoding, NoEncryption, PrivateFormat
from cryptography.x509.oid import NameOID
from yarl import URL

from data_reader import storage
from data_reader.errors import ReadError
from data_reader.grant import GrantFile
from tests.client import Reader
from tests.host import Host, new_key

LINK_LOCAL = ["169.254.169.254", "169.254.0.1", "169.254.255.255", "fe80::1", "febf::1", "::ffff:169.254.169.254"]


AWAY, HERE = "https://host.example/keys", "http://127.0.0.1:8081/keys"


async def fetched(url: str, keys: str = AWAY) -> ReadError:
    async with storage.session(URL(keys)) as http:
        source = storage.Source(http, GrantFile("a", url, {}, 100))
        with pytest.raises(ReadError) as error:
            await source._range(0, 10)
        return error.value


@pytest.fixture
def connected(monkeypatch: pytest.MonkeyPatch) -> list[Any]:
    """The addresses that a socket connects to. No connection leaves the test."""
    seen: list[Any] = []

    async def connect(_: Any, sock: socket.socket, address: Any) -> None:
        seen.append(address[0])
        raise ConnectionRefusedError("refused")

    monkeypatch.setattr(asyncio.SelectorEventLoop, "sock_connect", connect)
    return seen


@pytest.mark.parametrize("address", LINK_LOCAL)
def test_a_literal_address(connected: list[Any], address: str) -> None:
    host = f"[{address}]" if ":" in address else address
    error = asyncio.run(fetched(f"http://{host}/latest/meta-data"))
    assert (error.code, error.reason, connected) == ("storage_failed", "address", [])


@pytest.mark.parametrize("url", ["http://2852039166/", "http://0xa9fea9fe/", "http://169.254.43518/", "http://0251.0376.0251.0376/"])
def test_another_way_to_write_the_address(connected: list[Any], url: str) -> None:
    assert asyncio.run(fetched(url)).code == "storage_failed"
    assert connected == []


@pytest.mark.parametrize("address", LINK_LOCAL)
@pytest.mark.parametrize("scheme", ["http", "https"])
def test_a_name_that_leads_there(monkeypatch: pytest.MonkeyPatch, connected: list[Any], address: str, scheme: str) -> None:
    """The name gives a good address of a private network first, then both kinds of address, and then only the link-local one."""
    found: list[str] = []

    def lookup(host: str, port: int, *_: Any, **__: Any) -> list[Any]:
        assert host == "storage.example"
        return [
            (socket.AF_INET6 if ":" in a else socket.AF_INET, socket.SOCK_STREAM, 6, "", (a, port, 0, 0) if ":" in a else (a, port))
            for a in found
        ]

    monkeypatch.setattr(socket, "getaddrinfo", lookup)

    async def story() -> list[tuple[str, set[Any]]]:
        seen: list[tuple[str, set[Any]]] = []
        async with storage.session(URL(AWAY)) as http:
            source = storage.Source(http, GrantFile("a", f"{scheme}://storage.example/file", {}, 100))
            for found[:] in (["10.0.0.7"], [address, "10.0.0.7"], [address]):
                connector = (http.plain if scheme == "http" else http.proven).connector
                assert connector is not None
                connector.clear_dns_cache()  # type: ignore[attr-defined] # the connector of the session has this method
                connected.clear()
                with pytest.raises(ReadError) as error:
                    await source._range(0, 10)
                assert error.value.code == "storage_failed"
                seen.append((error.value.reason, set(connected)))
        return seen

    good, mixed, bad = asyncio.run(story())
    assert good == ("storage", {"10.0.0.7"})
    # The reason of a mixed name depends on the order of its addresses, which changes with each try.
    assert mixed[1] == {"10.0.0.7"}
    assert bad == ("address", set())


# Where clouds have the credentials or the settings of a machine. The reader does not know this list, and the tests must not need it to
# be complete: each address that is not in a permitted network is refused.
METADATA = ["169.254.169.254", "169.254.170.2", "169.254.170.23", "169.254.0.23", "100.100.100.200", "168.63.129.16", "192.0.0.192"]
METADATA_V6 = ["fd00:ec2::254", "fd00:ec2::23", "fd20:ce::254", "fe80::a9fe:a9fe"]
FORMS = ["{}", "::ffff:{}", "::{}", "64:ff9b::{}", "64:ff9b:1::{}"]
OUTSIDE = ["9.255.255.255", "11.0.0.0", "172.15.255.255", "172.32.0.0", "192.167.255.255", "192.169.0.0", "126.255.255.255", "128.0.0.0"]
OTHERS = [
    "0.0.0.0",
    "8.8.8.8",
    "100.64.0.1",
    "198.18.0.1",
    "224.0.0.1",
    "255.255.255.255",
    "::",
    "2001:db8::1",
    "2002:a9fe:a9fe::1",
    "fc00::1",
]
INSIDE = [
    "10.0.0.0",
    "10.255.255.255",
    "172.16.0.0",
    "172.31.255.255",
    "192.168.0.0",
    "192.168.255.255",
]
LOOPBACK = ["127.0.0.1", "127.0.0.53", "127.255.255.255", "::1"]


def lookup_of(address: str) -> Any:
    def lookup(_: str, port: int, *__: Any, **___: Any) -> list[Any]:
        if ":" in address:
            return [(socket.AF_INET6, socket.SOCK_STREAM, 6, "", (address, port, 0, 0))]
        return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", (address, port))]

    return lookup


@pytest.mark.parametrize("literal", [True, False])
@pytest.mark.parametrize("address", [*(form.format(a) for a in METADATA for form in FORMS), *METADATA_V6, *OUTSIDE, *OTHERS, *LOOPBACK])
def test_http_goes_to_no_address_outside_of_the_permitted_networks(
    monkeypatch: pytest.MonkeyPatch, connected: list[Any], address: str, literal: bool
) -> None:
    monkeypatch.setattr(socket, "getaddrinfo", lookup_of(address))
    host = "storage.example" if not literal else f"[{address}]" if ":" in address else address
    error = asyncio.run(fetched(f"http://{host}/file"))
    assert (error.code, error.reason, connected) == ("storage_failed", "address", [])


@pytest.mark.parametrize("address", INSIDE)
def test_http_goes_to_a_private_network(monkeypatch: pytest.MonkeyPatch, connected: list[Any], address: str) -> None:
    monkeypatch.setattr(socket, "getaddrinfo", lookup_of(address))
    assert asyncio.run(fetched("http://storage.example/file")).reason == "storage"
    assert set(connected) == {address}


@pytest.mark.parametrize("address", LOOPBACK)
@pytest.mark.parametrize("keys", [HERE, "http://localhost:8081/keys", "http://[::1]/keys", "https://127.0.0.1/keys"])
def test_http_goes_to_loopback_when_the_host_is_on_this_machine(
    monkeypatch: pytest.MonkeyPatch, connected: list[Any], address: str, keys: str
) -> None:
    """In a function of a cloud, the interface of the runtime is on loopback, and the host is on another machine."""
    monkeypatch.setattr(socket, "getaddrinfo", lookup_of(address))
    assert asyncio.run(fetched("http://storage.example/file", keys)).reason == "storage"
    assert set(connected) == {address}


@pytest.mark.parametrize(
    "keys", ["http://10.0.0.7/keys", "https://localhost.example/keys", "https://127.0.0.1.example/keys", "http://0.0.0.0/keys"]
)
def test_a_host_on_another_machine_opens_no_loopback(monkeypatch: pytest.MonkeyPatch, connected: list[Any], keys: str) -> None:
    monkeypatch.setattr(socket, "getaddrinfo", lookup_of("127.0.0.1"))
    assert asyncio.run(fetched("http://storage.example/file", keys)).reason == "address"
    assert connected == []


@pytest.mark.parametrize("address", ["169.254.169.254", "fd00:ec2::254", "8.8.8.8"])
def test_a_host_on_this_machine_opens_only_loopback(monkeypatch: pytest.MonkeyPatch, connected: list[Any], address: str) -> None:
    monkeypatch.setattr(socket, "getaddrinfo", lookup_of(address))
    assert asyncio.run(fetched("http://storage.example/file", HERE)).reason == "address"
    assert connected == []


@pytest.mark.parametrize("url", ["ftp://10.0.0.7/a", "file:///etc/passwd", "ws://10.0.0.7/a", "//10.0.0.7/a"])
def test_another_scheme_has_no_way(connected: list[Any], url: str) -> None:
    async def story() -> None:
        async with storage.session(URL(HERE)) as http:
            with pytest.raises(ValueError, match="scheme"):
                http.get(URL(url))

    asyncio.run(story())
    assert connected == []


def test_a_reader_away_from_its_host(host: Host) -> None:
    """The same file, by the address of the network of this container and by loopback, for a host that is on neither of them."""
    here = socket.gethostbyname(socket.gethostname())
    assert not here.startswith("127."), "this test needs a network"
    by_network = {**host.file("by_cell.h5ad"), "url": host.file("by_cell.h5ad")["url"].replace("127.0.0.1", here)}
    reader = Reader(f"{host.url.replace('127.0.0.1', here)}/keys")
    try:
        assert reader.read(host.grant(files=[by_network]), "facts").status == 200
        assert reader.read(host.grant("by_cell.h5ad"), "facts").refusal == (502, "storage_failed")
        assert reader.line(1)["reason"] == "address"
    finally:
        reader.close()


def test_https_goes_to_a_public_address(monkeypatch: pytest.MonkeyPatch, connected: list[Any]) -> None:
    monkeypatch.setattr(socket, "getaddrinfo", lookup_of("8.8.8.8"))
    assert asyncio.run(fetched("https://storage.example/file")).reason == "storage"
    assert set(connected) == {"8.8.8.8"}


def test_a_name_with_only_refused_addresses(monkeypatch: pytest.MonkeyPatch, connected: list[Any]) -> None:
    both = [*lookup_of("fe80::1")("", 443), *lookup_of("169.254.169.254")("", 443)]
    monkeypatch.setattr(socket, "getaddrinfo", lambda *_, **__: both)
    for scheme in ("http", "https"):
        assert asyncio.run(fetched(f"{scheme}://storage.example/file")).reason == "address"
    assert connected == []


def test_https_needs_a_certificate_that_proves_the_name(tmp_path: Path) -> None:
    """An address behind https is permitted because of this proof, thus a server without it gets no request."""
    key = new_key()
    name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "localhost")])
    now = datetime.now(UTC)
    certificate = (
        x509.CertificateBuilder(name, name, key.public_key(), 1, now - timedelta(days=1), now + timedelta(days=1))
        .add_extension(x509.SubjectAlternativeName([x509.DNSName("localhost")]), critical=False)
        .sign(key, hashes.SHA256())
    )
    (tmp_path / "server.pem").write_bytes(
        key.private_bytes(Encoding.PEM, PrivateFormat.PKCS8, NoEncryption()) + certificate.public_bytes(Encoding.PEM)
    )
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    context.load_cert_chain(tmp_path / "server.pem")
    requests: list[bytes] = []

    async def story() -> str:
        async def serve(reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
            requests.append(await reader.read(100))
            writer.close()

        async with await asyncio.start_server(serve, "127.0.0.1", 0, ssl=context) as server:
            return (await fetched(f"https://localhost:{server.sockets[0].getsockname()[1]}/file")).reason

    assert asyncio.run(story()) == "certificate"
    assert requests == []
