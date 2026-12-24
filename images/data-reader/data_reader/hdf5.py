"""Bounded reads of the arrays of an HDF5 file."""

import math
from collections.abc import Iterable
from typing import Any, NamedTuple

import h5py
import numpy as np
import numpy.typing as npt

from data_reader.errors import ReadError
from data_reader.limits import CHUNK_BYTES, READ_BYTES
from data_reader.remote import Range, Remote

Array = npt.NDArray[Any]
Box = tuple[tuple[int, int], ...]


class _Chunks(NamedTuple):
    first: Array  # the first index of each chunk, one row for a chunk
    start: Array  # its place in the file
    size: Array


class Field:
    """One field of an array of records, as an array."""

    def __init__(self, records: h5py.Dataset, name: str) -> None:
        self.records, self.name = records, name
        stored = records.dtype.fields[name][0]
        self.dtype: np.dtype[Any] = stored.base
        self.shape: tuple[int, ...] = (*records.shape, *stored.shape)
        self.ndim = len(self.shape)

    def __len__(self) -> int:
        return self.shape[0]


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
        # An array with no axis is one small value, which needs no plan.
        if not box or any(end <= first for first, end in box):
            return []
        if data.chunks is None:
            place = data.id.get_offset()
            if place is None:
                return []
            first = int(np.ravel_multi_index([a for a, _ in box], data.shape))
            last = int(np.ravel_multi_index([b - 1 for _, b in box], data.shape))
            # The size in the memory is another one when the array holds text of a variable length.
            size = data.id.get_storage_size() // math.prod(data.shape)
            return [(place + first * size, place + (last + 1) * size)]
        chunks = self._index(data)
        held = np.ones(len(chunks.start), dtype=bool)
        for axis, (first, end) in enumerate(box):
            held &= (chunks.first[:, axis] < end) & (chunks.first[:, axis] + data.chunks[axis] > first)
        return [(int(a), int(a + n)) for a, n in zip(chunks.start[held], chunks.size[held], strict=True)]

    def load(self, data: h5py.Dataset | Field, *box: tuple[int, int]) -> Array:
        """A part of an array, with its bytes fetched at the same time. An axis that the box does not name is whole."""
        if isinstance(data, Field):
            return self._load_field(data, *box)
        whole = (*box, *((0, size) for size in data.shape[len(box) :]))
        self._bound(data, [max(0, b - a) for a, b in whole], data.dtype)
        self.remote.plan(self.spans(data, whole))
        return self.held(data, whole)

    def _load_field(self, data: Field, *box: tuple[int, int]) -> Array:
        """The storage gives the whole records. The library also reads each text of a variable length in them, for each field."""
        rows, *inside = box or ((0, data.shape[0]),)
        self._bound(data.records, (max(0, rows[1] - rows[0]), *data.shape[1:]), data.dtype)
        self.remote.plan(self.spans(data.records, (rows,)))
        found = np.asarray(data.records.fields(data.name)[slice(*rows)])
        return found[(slice(None), *(slice(*some) for some in inside))]

    def held(self, data: h5py.Dataset, box: Box) -> Array:
        """A part of an array that a plan already has."""
        return np.asarray(data[tuple(slice(a, b) for a, b in box)])

    def oversized_chunk(self, data: h5py.Dataset, copies: int = 0) -> int:
        """What the memory must hold to unpack the worst chunk, when this is too much, else 0. A read can hold more copies of it."""
        unpacked = self._largest_chunk(data)
        # The packed bytes two times, a buffer of up to two times the chunk, the shuffle, and a copy. No index is necessary for these.
        if 6 * unpacked <= CHUNK_BYTES:
            return 0
        if unpacked > READ_BYTES:
            return unpacked
        packed = np.maximum(self._index(data).size, 1)
        if not len(packed):
            return 0
        # The gzip of HDF5 starts with a buffer of the packed size, and doubles it until the chunk fits.
        buffer = packed * 2 ** np.ceil(np.log2(np.maximum(unpacked / packed, 1))) if data.compression == "gzip" else unpacked
        needed = int((2 * packed + buffer).max()) + (copies + bool(data.shuffle)) * unpacked
        return needed if needed > CHUNK_BYTES else 0

    def _bound(self, stored: h5py.Dataset, shape: Iterable[int], dtype: np.dtype[Any]) -> None:
        """Refuse a read whose answer is too large, or one of whose chunks is. HDF5 unpacks a whole chunk, also for a small part of it."""
        if max(math.prod(int(size) for size in shape) * dtype.itemsize, self._largest_chunk(stored)) > READ_BYTES:
            raise ReadError("too-large", "address_space")

    def _largest_chunk(self, data: h5py.Dataset) -> int:
        """The bytes of a chunk, unpacked. A chunk that is not in the file has only the fill value, and HDF5 unpacks nothing."""
        unpacked = math.prod(data.chunks) * data.dtype.itemsize if data.chunks else 0
        return 0 if unpacked > READ_BYTES and not len(self._index(data).size) else unpacked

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
    """Whether a node is an array with one axis, this count of entries, and numbers or text of these kinds."""
    return (
        isinstance(node, h5py.Dataset | Field)
        and len(node.shape or ()) == 1
        and count in (None, node.shape[0])
        and node.dtype.kind in kinds
        # Lists and references have the same kind as text of a variable length.
        and (node.dtype.kind != "O" or h5py.check_string_dtype(node.dtype) is not None)
    )


def vector(node: object, count: int | None = None, kinds: str = "iu") -> h5py.Dataset | Field:
    """An array that the reader uses as places, codes, or a mask. A file can hold anything there, thus each of them comes through here,
    and its numbers through `within`."""
    if not is_vector(node, count, kinds):
        raise ReadError("unsupported", "layout")
    return node


def within(numbers: Array, low: int, high: int) -> Array:
    """The numbers as i8, when each one is between the bounds."""
    return checked(numbers, low, high).astype("i8")


def checked(numbers: Array, low: int, high: int) -> Array:
    """The same numbers, when each one is between the bounds."""
    if len(numbers) and (numbers.min() < low or numbers.max() > high):
        raise ReadError("unsupported", "layout")
    return numbers


def total(ranges: Iterable[Range]) -> int:
    return sum(end - start for start, end in ranges)
