"""The file of one read, as a decoder sees it. Its bytes come from the service, over the one descriptor that the process has."""

import os
import struct
from bisect import bisect_right
from collections.abc import Iterable, Sequence

from data_reader.errors import ReadError
from data_reader.limits import KIB, RANGE_BYTES, READ_BYTES, STRIP_BYTES

Range = tuple[int, int]

BLOCK = 256 * KIB
# A whole strip of an image, because a second call of the library can need the same strip.
_BLOCKS_KEPT = STRIP_BYTES // BLOCK
_BLOCKS_AT_ONCE = 16
_GAP = 64 * KIB

# A node of the index of the chunks (B-tree, version 1): its head, then a key before and after each of its 64 children.
_NODE_HEAD = 24
_NODE_CHILDREN = 64


def write_all(descriptor: int, data: bytes) -> None:
    view = memoryview(data)
    while view:
        view = view[os.write(descriptor, view) :]


def read_all(descriptor: int, count: int) -> bytes:
    data = bytearray(count)
    view = memoryview(data)
    while view:
        got = os.readv(descriptor, [view])
        if got == 0:
            raise EOFError
        view = view[got:]
    return bytes(data)


def joined(ranges: Iterable[Range], files: Sequence[int] = ()) -> list[Range]:
    """The ranges as few requests: near ones together, and none above the size of a request. `files` has the start of each file, and a
    request never takes the bytes between two files, because no range needs them."""
    out: list[Range] = []
    for start, end in sorted(ranges):
        is_near = out and start - out[-1][1] <= _GAP and end - out[-1][0] <= RANGE_BYTES
        if is_near and bisect_right(files, start) == bisect_right(files, out[-1][0]):
            out[-1] = (out[-1][0], max(out[-1][1], end))
            continue
        while end - start > RANGE_BYTES:
            out.append((start, start + RANGE_BYTES))
            start += RANGE_BYTES
        out.append((start, end))
    return out


class Remote:
    """A read-only file object.

    `plan` gets known ranges at the same time and keeps them until the next plan. A read outside of the plan takes a block, and more
    blocks at a time while the reads go forward. HDF5 reads the index of the chunks one node at a time, from everywhere in the file.
    Thus a node that goes by brings all its children at the same time.

    A library can hide an error of this object, thus the object also keeps it in `error`. `waits` is how often a read may still wait for the
    storage. `files` has the start of each file, when there is more than one. `has_nodes` says that the file is HDF5. In another file,
    bytes that look like a node are something else.
    """

    def __init__(self, descriptor: int, size: int) -> None:
        self.size = size
        self.error: ReadError | None = None
        self.waits: int | None = None
        self.has_nodes = False
        self.files: Sequence[int] = ()
        self._descriptor = descriptor
        self._position = 0
        self._fetched = 0
        self._planned: list[tuple[int, int, bytes]] = []
        self._plan_starts: list[int] = []
        self._blocks: dict[int, bytes] = {}
        self._ahead = 1
        self._nodes: dict[int, bytes] = {}

    def _planned_covers(self, ranges: Sequence[Range]) -> bool:
        for start, end in ranges:
            entry = self._planned_at(start)
            if entry is None or end > entry[1]:
                return False
        return True

    def plan(self, ranges: Iterable[Range]) -> None:
        wanted = joined(ranges, self.files)
        if wanted and self._planned_covers(wanted):
            return
        self._planned = []
        self._plan_starts = []
        self._planned = [(start, end, data) for (start, end), data in zip(wanted, self._fetch(wanted), strict=True)]
        self._plan_starts = [start for start, _, _ in self._planned]

    def _fetch(self, ranges: Sequence[Range]) -> list[bytes]:
        if not ranges:
            return []
        needed = self._fetched + sum(end - start for start, end in ranges)
        try:
            if any(start < 0 or end <= start or end > self.size for start, end in ranges):
                raise ReadError("unsupported", "outside_file")
            if needed > READ_BYTES:
                raise ReadError("too-large", "source_bytes", needed=needed)
            if self.waits == 0:
                raise ReadError("too-large", "time")
        except ReadError as error:
            self.error = error
            raise
        self._fetched = needed
        if self.waits is not None:
            self.waits -= 1
        write_all(self._descriptor, struct.pack(f"<I{2 * len(ranges)}Q", len(ranges), *(n for r in ranges for n in (r[0], r[1] - r[0]))))
        return [read_all(self._descriptor, end - start) for start, end in ranges]

    def _block(self, number: int) -> bytes:
        if number not in self._blocks:
            self._ahead = min(2 * self._ahead, _BLOCKS_AT_ONCE) if number - 1 in self._blocks else 1
            start = number * BLOCK
            [data] = self._fetch([(start, min(start + self._ahead * BLOCK, self.size))])
            new = {number + at // BLOCK: data[at : at + BLOCK] for at in range(0, len(data), BLOCK)}
            for old in list(self._blocks)[: max(0, len(self._blocks) + len(new) - _BLOCKS_KEPT)]:
                del self._blocks[old]
            self._blocks.update(new)
        return self._blocks[number]

    def _bring_children(self, node: bytes) -> None:
        kind, level, count = struct.unpack_from("<BBH", node, 4)
        key, rest = divmod(len(node) - _NODE_HEAD - 8 * _NODE_CHILDREN, _NODE_CHILDREN + 1)
        if kind != 1 or level == 0 or rest or key <= 0 or count > _NODE_CHILDREN:
            return
        places = (struct.unpack_from("<Q", node, _NODE_HEAD + key + at * (key + 8))[0] for at in range(count))
        # This is only a hint. HDF5 reads a node that is not here on its own, and finds what is wrong with it.
        children = [(place, place + len(node)) for place in places if place not in self._nodes and place + len(node) <= self.size]
        wanted = joined(children)
        if self._fetched + sum(end - start for start, end in wanted) > READ_BYTES:
            return
        got = list(zip(wanted, self._fetch(wanted), strict=True))
        for start, end in children:
            for (first, last), data in got:
                if first <= start and end <= last:
                    self._nodes[start] = data[start - first : end - first]

    def readinto(self, buffer: memoryview) -> int:
        view = memoryview(buffer).cast("B")
        if len(node := self._nodes.get(self._position, b"")) == len(view) > 0:
            view[:] = node
            self._position += len(node)
        else:
            node = b""
        done = len(node) or self._read(view)
        if self.has_nodes and done == len(view) > _NODE_HEAD and bytes(view[:4]) == b"TREE":
            self._bring_children(bytes(view))
        return done

    def _planned_at(self, position: int) -> tuple[int, int, bytes] | None:
        at = bisect_right(self._plan_starts, position) - 1
        if at >= 0:
            entry = self._planned[at]
            if position < entry[1]:
                return entry
        return None

    def _read(self, view: memoryview) -> int:
        end = min(self._position + len(view), self.size)
        done = 0
        while self._position < end:
            if (entry := self._planned_at(self._position)) is not None:
                start, _, data = entry
                piece = memoryview(data)[self._position - start : end - start]
            else:
                number, offset = divmod(self._position, BLOCK)
                piece = memoryview(self._block(number))[offset : offset + end - self._position]
            view[done : done + len(piece)] = piece
            done += len(piece)
            self._position += len(piece)
        return done

    def read(self, count: int = -1) -> bytes:
        pos = self._position
        if not self.has_nodes and 0 <= pos < self.size:
            end = self.size if count < 0 else min(pos + count, self.size)
            if end <= pos:
                return b""
            if (entry := self._planned_at(pos)) is not None and end <= entry[1]:
                self._position = end
                return entry[2][pos - entry[0] : end - entry[0]]
            if not self._planned:
                number, offset = divmod(pos, BLOCK)
                if offset + (end - pos) <= BLOCK:
                    block = self._block(number)
                    take = min(len(block) - offset, end - pos)
                    self._position = pos + take
                    return block[offset : offset + take]
        data = bytearray(max(0, self.size - pos) if count < 0 else count)
        return bytes(data[: self.readinto(memoryview(data))])

    def seek(self, offset: int, whence: int = os.SEEK_SET) -> int:
        base = {os.SEEK_SET: 0, os.SEEK_CUR: self._position, os.SEEK_END: self.size}[whence]
        self._position = base + offset
        return self._position

    def tell(self) -> int:
        return self._position

    def seekable(self) -> bool:
        return True

    def flush(self) -> None:
        pass
