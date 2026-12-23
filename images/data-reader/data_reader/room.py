"""The memory of the machine, shared by the reads that run at the same time."""

import asyncio
import os
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from pathlib import Path

from data_reader.errors import ReadError
from data_reader.limits import PLACE_SECONDS, READ_SERVICE_MEMORY, READS_AT_ONCE, SERVICE_MEMORY

# The limit of the container, from the second and from the first version of the control groups of Linux.
_LIMITS = (Path("/sys/fs/cgroup/memory.max"), Path("/sys/fs/cgroup/memory/memory.limit_in_bytes"))


def machine_memory() -> int:
    """The memory of the machine or of its container, the smaller one."""
    found = [os.sysconf("SC_PHYS_PAGES") * os.sysconf("SC_PAGE_SIZE")]
    for path in _LIMITS:
        try:
            found.append(int(path.read_text()))
        except (OSError, ValueError):
            continue  # The file is not there, or it says `max`.
    return min(found)


class Room:
    """A read that finds no room waits in the order of its arrival. Thus small reads do not hold back a large one without end."""

    def __init__(self, memory: int) -> None:
        self._all = self._free = memory - SERVICE_MEMORY
        self._running = 0
        # Only the first read of the queue looks for room. The lock gives the turn in the order of the arrival.
        self._turn = asyncio.Lock()
        self._changed = asyncio.Event()

    @asynccontextmanager
    async def place(self, decoder_memory: int) -> AsyncIterator[None]:
        needed = decoder_memory + READ_SERVICE_MEMORY
        if needed > self._all:
            raise ReadError("too-large", "address_space", needed=needed)
        try:
            async with asyncio.timeout(PLACE_SECONDS), self._turn:
                while needed > self._free or self._running == READS_AT_ONCE:
                    self._changed.clear()
                    await self._changed.wait()
                self._free -= needed
                self._running += 1
        except TimeoutError:
            raise ReadError("busy", "places", retry_after=1) from None
        try:
            yield
        finally:
            self._free += needed
            self._running -= 1
            self._changed.set()
