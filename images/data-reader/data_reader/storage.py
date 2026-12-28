"""The ranges of one version of each file, from the signed downloads of the grant."""

import asyncio
import socket
import time
from bisect import bisect_right
from collections import deque
from collections.abc import AsyncIterator, Iterator, Sequence
from contextlib import AbstractAsyncContextManager, asynccontextmanager
from dataclasses import dataclass
from functools import partial
from ipaddress import IPv4Network, IPv6Address, IPv6Network, ip_address, ip_network
from itertools import accumulate
from typing import Any

import aiohttp
from yarl import URL

from data_reader.errors import ReadError
from data_reader.grant import GrantFile
from data_reader.limits import RANGE_BYTES, RANGES_AT_ONCE, READ_BYTES, READS_AT_ONCE
from data_reader.remote import Range

_RETRY_SECONDS = 0.1


class _Again(Exception):
    """A failure that can end with a new try."""


# Plain http does not prove who answers, thus it goes only to these networks, where the storage of a cluster is. A cloud gives the
# credentials of a machine over plain http, at addresses that are in none of them.
_PRIVATE = tuple(map(ip_network, ("10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16")))
# On a laptop, the host is on the machine of the reader: at loopback, or in 0.0.0.0/8 for a container of OrbStack. Each other service of
# the machine is there too, and the interface of the runtime in a function of a cloud. Thus only the origin of an http key set may be there.
_MACHINE = tuple(map(ip_network, ("127.0.0.0/8", "::1/128", "0.0.0.0/8")))

Networks = tuple[IPv4Network | IPv6Network, ...]


class _Refused(OSError):
    """The reader does not connect to this address."""


def _socket(networks: Networks | None, address: tuple[Any, ...]) -> socket.socket:
    """The socket for one connection. The address is the one that the socket connects to, after the lookup of the name. Without networks,
    the certificate decides, but the machine of the reader stays closed."""
    family, kind, protocol, _, place = address
    found = ip_address(place[0])
    real = (found.ipv4_mapped if isinstance(found, IPv6Address) else None) or found
    # Linux takes :: and 0.0.0.0 as loopback.
    on_machine = real.is_unspecified or any(real in network for network in _MACHINE)
    if real.is_link_local or (on_machine if networks is None else not any(found in network for network in networks)):
        # aiohttp gives this error on only when each address of the name has the same text.
        raise _Refused("a refused address")
    return socket.socket(family, kind, protocol)


def _session(networks: Networks | None) -> aiohttp.ClientSession:
    return aiohttp.ClientSession(
        # One more than all reads can use, thus the fetch of the keys never waits for them.
        connector=aiohttp.TCPConnector(limit=RANGES_AT_ONCE * READS_AT_ONCE + 1, socket_factory=partial(_socket, networks)),
        timeout=aiohttp.ClientTimeout(total=None, sock_connect=5, sock_read=10),
        cookie_jar=aiohttp.DummyCookieJar(),
        auto_decompress=False,
        # The grant names each header that the storage gets.
        skip_auto_headers=("User-Agent", "Accept", "Accept-Encoding"),
    )


@dataclass(frozen=True)
class Http:
    """The ways to a storage. A redirect could change the way, thus the reader follows none."""

    keys_url: URL
    host: aiohttp.ClientSession
    plain: aiohttp.ClientSession
    proven: aiohttp.ClientSession

    def get(self, url: URL, headers: dict[str, str] | None = None) -> AbstractAsyncContextManager[aiohttp.ClientResponse]:
        ways = {"http": self.host if _origin(url) == _origin(self.keys_url) else self.plain, "https": self.proven}
        if url.scheme not in ways:
            raise ValueError("no way for this scheme")
        return ways[url.scheme].get(url, headers=headers, allow_redirects=False)


@asynccontextmanager
async def session(keys_url: URL) -> AsyncIterator[Http]:
    """The ways for a reader whose host is at this address."""
    async with _session((*_PRIVATE, *_MACHINE)) as host, _session(_PRIVATE) as plain, _session(None) as proven:
        yield Http(keys_url, host, plain, proven)


def _origin(url: URL) -> tuple[str, str | None, int | None]:
    # The client connects to the raw host. The other form changes capitals and decodes a name.
    return url.scheme, url.raw_host, url.port


class Source:
    """The files of a read. A decoder asks for their bytes as if the files were one, each at the end of the one before."""

    def __init__(self, http: Http, files: Sequence[GrantFile]) -> None:
        self.size = sum(file.size for file in files)
        self.bytes = 0
        self.requests = 0
        self.seconds = 0.0
        # True while the decoder waits for the storage.
        self.waiting = False
        self._http = http
        self._files = files
        self._starts = [0, *accumulate(file.size for file in files)]

    async def copy(self, ranges: Sequence[Range], writer: asyncio.StreamWriter) -> None:
        """Send the ranges to the decoder in their order. At most the ranges of the window are in memory."""
        # The decoder can be under the control of a hostile file, thus its requests are checked here again.
        needed = self.bytes + sum(end - start for start, end in ranges)
        if any(not 0 <= start < end <= self.size or end - start > RANGE_BYTES for start, end in ranges):
            raise ReadError("unsupported", "outside_file")
        if needed > READ_BYTES:
            raise ReadError("too-large", "source_bytes", needed=needed)
        window: deque[asyncio.Task[bytes]] = deque()
        try:
            for wanted in self._pieces(ranges):
                if len(window) == RANGES_AT_ONCE:
                    await self._send(window.popleft(), writer)
                window.append(asyncio.create_task(self._range(*wanted)))
            while window:
                await self._send(window.popleft(), writer)
        finally:
            for task in window:
                task.cancel()
            await asyncio.gather(*window, return_exceptions=True)

    def _pieces(self, ranges: Sequence[Range]) -> Iterator[tuple[GrantFile, int, int]]:
        """The ranges in the files. A range that goes over the end of a file has a piece in each one."""
        for start, end in ranges:
            while start < end:
                at = bisect_right(self._starts, start) - 1
                stop = min(end, self._starts[at + 1])
                yield self._files[at], start - self._starts[at], stop - self._starts[at]
                start = stop

    async def _send(self, data: asyncio.Task[bytes], writer: asyncio.StreamWriter) -> None:
        self.waiting, started = True, time.monotonic()
        try:
            writer.write(await data)
            self.waiting = False
        finally:
            self.seconds += time.monotonic() - started
        # A decoder that does not read its bytes stops here, and this is no failure of the storage.
        await writer.drain()

    async def _range(self, file: GrantFile, start: int, end: int) -> bytes:
        again = True
        while True:
            try:
                return await self._try(file, start, end)
            except (_Again, aiohttp.ClientError, asyncio.IncompleteReadError, TimeoutError) as error:
                if isinstance(error, aiohttp.ClientConnectorError) and isinstance(error.os_error, _Refused):
                    raise ReadError("storage_failed", "address") from None
                if isinstance(error, aiohttp.ClientConnectorCertificateError):
                    raise ReadError("storage_failed", "certificate") from None
                if not again:
                    raise ReadError("storage_failed", "storage") from None
            again = False
            await asyncio.sleep(_RETRY_SECONDS)

    async def _try(self, file: GrantFile, start: int, end: int) -> bytes:
        self.requests += 1
        headers = {**file.headers, "Range": f"bytes={start}-{end - 1}"}
        async with self._http.get(URL(file.url, encoded=True), headers) as answer:
            place = answer.headers.get("Content-Range", "")
            size = place.rpartition("/")[2]
            if answer.status in (404, 412) or (answer.status in (206, 416) and size.isdecimal() and int(size) != file.size):
                raise ReadError("file_changed", "version")
            if answer.status == 206 and place == f"bytes {start}-{end - 1}/{file.size}":
                data = await answer.content.readexactly(end - start)
                self.bytes += len(data)
                return data
            if answer.status in (408, 429) or answer.status >= 500:
                raise _Again
            # Leaving the block with an unread body ends the connection, thus an ignored range does not send the whole file.
            raise ReadError("storage_failed", "storage")
