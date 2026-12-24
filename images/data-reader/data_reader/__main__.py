"""Start the service. The settings come from the environment, and no other process sees them."""

import asyncio
import ctypes
import os
import sys

from aiohttp import web

from data_reader.grant import parsed_address
from data_reader.service import application, lock_works

_PR_SET_DUMPABLE = 4


def main() -> None:
    try:
        keys_url = parsed_address(os.environ.get("GRANT_KEYS_URL", ""))
    except ValueError:
        sys.exit("GRANT_KEYS_URL is not an http or https address. It is the address of the key set of the host that signs the grants.")
    origins = frozenset(filter(None, os.environ.get("ORIGINS", "").split(",")))
    port = int(os.environ.get("PORT", "8080"))

    # A decoder gets the environment of this process, and a cloud puts credentials there.
    os.environ.clear()
    # Each thread of OpenBLAS, and each arena of the C library, reserves memory, which counts for the limit of a decoder.
    os.environ.update({"OPENBLAS_NUM_THREADS": "1", "MALLOC_ARENA_MAX": "2"})
    # No other process of this user can then read the memory or the first environment of this one.
    if ctypes.CDLL(None).prctl(_PR_SET_DUMPABLE, 0, 0, 0, 0) != 0:
        sys.exit("The platform does not let the service hide its memory.")
    if not asyncio.run(lock_works()):
        sys.exit("No decoder started, or the platform refused its lock (seccomp). The data reader does not start without the lock.")
    web.run_app(application(keys_url, origins), port=port, access_log=None, handler_cancellation=True, print=None)


if __name__ == "__main__":
    main()
