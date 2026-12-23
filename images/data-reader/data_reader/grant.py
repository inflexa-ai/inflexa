"""The grant that a host signs, and the public keys that prove it."""

import asyncio
import re
import time
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from typing import Any
from unicodedata import category

import jwt
from yarl import URL

from data_reader.errors import ReadError
from data_reader.limits import CLOCK_SKEW_SECONDS, GRANT_FILES, GRANT_SECONDS, KEYS_LIFE_SECONDS, KEYS_SECONDS

_HEADER_NAME = re.compile(r"[!#$%&'*+.^_`|~0-9A-Za-z-]+")
_HEADER_TEXT = re.compile(r"[\t\x20-\x7e]*")
# Printable ASCII with no user, no fragment, and no backslash, which some programs read as a slash.
_ADDRESS = re.compile(r"https?://[^/?#@\\]+([/?][^#\\]*)?")
# The reader sets the range, and the HTTP client sets the others.
_HEADERS_OF_THE_READER = (
    "connection",
    "content-length",
    "host",
    "if-range",
    "keep-alive",
    "range",
    "te",
    "trailer",
    "transfer-encoding",
    "upgrade",
)


@dataclass(frozen=True)
class GrantFile:
    path: str
    url: str
    headers: dict[str, str]
    size: int


@dataclass(frozen=True)
class Grant:
    files: list[GrantFile]
    ends: int


class Keys:
    """The key set of the host.

    The reader fetches the set again for a key that it does not have, but not more often than the contract says. It also fetches an old
    set again, because the host can remove a key.

    All callers share one fetch, and it belongs to this object. A caller that goes away does not end it.
    """

    def __init__(self, fetch: Callable[[], Awaitable[Any]]) -> None:
        self._fetch = fetch
        self._keys: dict[str, jwt.PyJWK] = {}
        self._tried_at = self._fetched_at = -float(KEYS_LIFE_SECONDS)
        self._running: asyncio.Task[bool] | None = None

    async def get(self, kid: str) -> jwt.PyJWK:
        started = False
        if self._must_fetch(kid):
            if self._running is None:
                waited = time.monotonic() - self._tried_at
                if waited < KEYS_SECONDS:
                    raise ReadError("busy", "keys", retry_after=int(KEYS_SECONDS - waited) + 1)
                started, self._tried_at = True, time.monotonic()
                self._running = asyncio.create_task(self._refresh())
            if not await asyncio.shield(self._running):
                raise ReadError("busy", "keys", retry_after=KEYS_SECONDS)
        if kid in self._keys:
            return self._keys[kid]
        if started:
            raise ReadError("grant_invalid", "token")
        # The host can publish the key after the fetch of another caller started.
        raise ReadError("busy", "keys", retry_after=KEYS_SECONDS)

    def _must_fetch(self, kid: str) -> bool:
        return kid not in self._keys or time.monotonic() - self._fetched_at >= KEYS_LIFE_SECONDS

    async def _refresh(self) -> bool:
        try:
            found = jwt.PyJWKSet.from_dict(await self._fetch())
            self._keys = {
                key.key_id: key for key in found.keys if key.key_id and key.key_type == "RSA" and key.public_key_use in (None, "sig")
            }
            self._fetched_at = self._tried_at
            return True
        except Exception:
            # The set comes over the network, and each failure of it has the same answer: the client tries again.
            return False
        finally:
            self._running = None


async def check(token: str, keys: Keys) -> Grant:
    """A valid grant. It can end after this check, thus the read and its answer have a deadline."""
    try:
        kid = jwt.get_unverified_header(token).get("kid")
    except (jwt.InvalidTokenError, ValueError):
        raise ReadError("grant_invalid", "token") from None
    if not isinstance(kid, str):
        raise ReadError("grant_invalid", "token")
    key = await keys.get(kid)
    try:
        # The times are checked below, against one clock.
        claims = jwt.decode(
            token, key, algorithms=["RS256"], audience="data-reader", options={"verify_exp": False, "verify_iat": False, "require": ["aud"]}
        )
        issued, ends = claims["iat"], claims["exp"]
        if type(issued) is not int or type(ends) is not int or not 0 < ends - issued <= GRANT_SECONDS:
            raise ValueError
        if not isinstance(claims["files"], list) or not 1 <= len(claims["files"]) <= GRANT_FILES:
            raise ValueError
        files = [_file(file) for file in claims["files"]]
    except (jwt.InvalidTokenError, KeyError, TypeError, ValueError):
        raise ReadError("grant_invalid", "token") from None
    now = time.time()
    if issued > now + CLOCK_SKEW_SECONDS:
        raise ReadError("grant_invalid", "token")
    if now >= ends:
        raise ReadError("grant_expired", "token")
    return Grant(files, ends)


def parsed_address(url: str) -> URL:
    """The address, exactly as it is, because a change breaks its signature."""
    address = URL(url, encoded=True) if _ADDRESS.fullmatch(url) and url.isascii() and url.isprintable() and " " not in url else None
    if address is None or not address.host or not address.port:
        raise ValueError
    return address


def _file(value: Any) -> GrantFile:
    if not isinstance(value, dict):
        raise ValueError
    path, url, headers, size = value["path"], value["url"], value["headers"], value["size"]
    if not isinstance(path, str) or not isinstance(url, str) or not isinstance(headers, dict) or type(size) is not int or size < 0:
        raise ValueError
    if any(name in ("", ".", "..") for name in path.split("/")) or "\\" in path or any(category(letter) in ("Cc", "Cs") for letter in path):
        raise ValueError
    parsed_address(url)
    for name, text in headers.items():
        if not isinstance(text, str) or not _HEADER_NAME.fullmatch(name) or not _HEADER_TEXT.fullmatch(text):
            raise ValueError
        if name.casefold() in _HEADERS_OF_THE_READER:
            raise ValueError
    return GrantFile(path, url, headers, size)
