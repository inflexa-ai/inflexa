"""Start the service. The settings come from the environment."""

import asyncio
import os
import sys
from ipaddress import ip_address

from aiohttp import web

from data_reader.errors import ReadError
from data_reader.grant import parsed_address
from data_reader.service import application, platform_locks


def main() -> None:
    try:
        keys_url = parsed_address(os.environ.get("GRANT_KEYS_URL", ""))
    except ValueError:
        sys.exit("GRANT_KEYS_URL is not an http or https address. It is the address of the key set of the host that signs the grants.")
    origins = frozenset(filter(None, os.environ.get("ORIGINS", "").split(",")))
    port = int(os.environ.get("PORT", "8080"))
    host = os.environ.get("HOST")
    if host is not None and not _is_plain_address(host):
        sys.exit("HOST is not one IP address. It is the address that the service listens on. Without it, the service listens on each one.")
    needs_lock = "LOCK" in os.environ
    if needs_lock and os.environ["LOCK"] != "required":
        sys.exit("LOCK is not `required`. With it, the service does not start on a platform that refuses the lock of the decoders.")

    # A decoder gets the environment of this process, and a cloud puts credentials there.
    os.environ.clear()
    # Each thread of OpenBLAS, and each arena of the C library, reserves memory, which counts for the limit of a decoder.
    os.environ.update({"OPENBLAS_NUM_THREADS": "1", "MALLOC_ARENA_MAX": "2"})
    try:
        locked = asyncio.run(platform_locks())
    except ReadError:
        sys.exit("No decoder started, or its lock does not hold. The data reader does not start.")
    if not locked and needs_lock:
        sys.exit("The platform refuses the lock (seccomp), and LOCK requires it. The data reader does not start.")
    if not locked:
        print("The platform refuses the lock (seccomp). The decoders run without the lock, with their limits.", file=sys.stderr, flush=True)
    web.run_app(
        application(keys_url, origins, locked),
        host=host,
        port=port,
        access_log=None,
        handler_cancellation=True,
        print=None,
        # Nobody checked the sender of a body while it comes, thus the server unpacks none.
        auto_decompress=False,
    )


def _is_plain_address(text: str) -> bool:
    try:
        ip_address(text)
    except ValueError:
        return False
    # Linux ignores the interface in `::%1`, and listens on each one.
    return "%" not in text


if __name__ == "__main__":
    main()
