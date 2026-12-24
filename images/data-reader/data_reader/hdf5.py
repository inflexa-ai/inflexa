"""Bounded reads of the arrays of an HDF5 file."""

from collections.abc import Iterable
from typing import Any, NamedTuple

import h5py
import numpy as np
import numpy.typing as npt

from data_reader.errors import ReadError
from data_reader.limits import READ_BYTES
from data_reader.remote import Range, Remote

Array = npt.NDArray[Any]
Box = tuple[tuple[int, int], ...]


class _Chunks(NamedTuple):
    first: Array  # the first index of each chunk, one row for a chunk
    start: Array  # its place in the file
    size: Array


class Hdf5:
    def __init__(self, remote: Remote) -> None:
        self.remote = remote
        remote.has_nodes = True
        # The reader decodes each chunk one time, thus the cache of chunks only takes memory.
        self.file = h5py.File(remote, "r", rdcc_nbytes=0)
        self._chunks: dict[Any, _Chunks] = {}

    def spans(self, data: h5py.Dataset, box: Box) -> list[Range]:
        """The places in the file that hold a part of an array. The box has a first and an end index for each axis."""
        _refuse_what_no_read_can_do(data)
        if any(end <= first for first, end in box):
            return []
        if data.chunks is None:
            place = data.id.get_offset()
            if place is None:
                return []
            first = int(np.ravel_multi_index([a for a, _ in box], data.shape))
            last = int(np.ravel_multi_index([b - 1 for _, b in box], data.shape))
            return [(place + first * data.dtype.itemsize, place + (last + 1) * data.dtype.itemsize)]
        chunks = self._index(data)
        held = np.ones(len(chunks.start), dtype=bool)
        for axis, (first, end) in enumerate(box):
            held &= (chunks.first[:, axis] < end) & (chunks.first[:, axis] + data.chunks[axis] > first)
        return [(int(a), int(a + n)) for a, n in zip(chunks.start[held], chunks.size[held], strict=True)]

    def load(self, data: h5py.Dataset, *box: tuple[int, int]) -> Array:
        """A part of an array, with its bytes fetched at the same time. An axis that the box does not name is whole."""
        whole = (*box, *((0, size) for size in data.shape[len(box) :]))
        if int(np.prod([max(0, b - a) for a, b in whole], dtype=object)) * data.dtype.itemsize > READ_BYTES:
            raise ReadError("too-large", "address_space")
        self.remote.plan(self.spans(data, whole))
        return self.held(data, whole)

    def held(self, data: h5py.Dataset, box: Box) -> Array:
        """A part of an array that a plan already has."""
        return np.asarray(data[tuple(slice(a, b) for a, b in box)])

    def _index(self, data: h5py.Dataset) -> _Chunks:
        # One walk of the index. A lookup of one chunk at a time walks the index again for each chunk.
        if data.id not in self._chunks:
            rows: list[tuple[int, ...]] = []
            data.id.chunk_iter(lambda chunk: rows.append((*chunk.chunk_offset, chunk.byte_offset, chunk.size)))
            table = np.array(rows, dtype=np.int64).reshape(len(rows), data.ndim + 2)
            self._chunks[data.id] = _Chunks(table[:, :-2], table[:, -2], table[:, -1])
        return self._chunks[data.id]


def _refuse_what_no_read_can_do(data: h5py.Dataset) -> None:
    settings = data.id.get_create_plist()
    if data.is_virtual or settings.get_external_count() > 0:
        raise ReadError("unsupported", "outside_file")
    if any(not h5py.h5z.filter_avail(settings.get_filter(at)[0]) for at in range(settings.get_nfilters())):
        raise ReadError("unsupported", "compression")


def is_vector(node: object, count: int | None = None, kinds: str = "iu") -> bool:
    """Whether a node is an array with one axis, this count of entries, and numbers of these kinds."""
    return isinstance(node, h5py.Dataset) and len(node.shape or ()) == 1 and count in (None, node.shape[0]) and node.dtype.kind in kinds


def vector(node: object, count: int | None = None, kinds: str = "iu") -> h5py.Dataset:
    """An array that the reader uses as places, codes, or a mask. A file can hold anything there, thus each of them comes through here,
    and its numbers through `within`."""
    if not is_vector(node, count, kinds):
        raise ReadError("unsupported", "layout")
    return node


def within(numbers: Array, low: int, high: int) -> Array:
    """The numbers as i8, when each one is between the bounds."""
    if len(numbers) and (numbers.min() < low or numbers.max() > high):
        raise ReadError("unsupported", "layout")
    return numbers.astype("i8")


def total(ranges: Iterable[Range]) -> int:
    return sum(end - start for start, end in ranges)
