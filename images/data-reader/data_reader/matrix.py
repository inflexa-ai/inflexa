"""One feature of a matrix of cells, from each way to store it."""

import math
from collections.abc import Callable, Iterator
from functools import cache
from typing import Protocol

import h5py
import numpy as np

from data_reader.errors import ReadError
from data_reader.hdf5 import Array, Hdf5, checked, total, vector, within
from data_reader.limits import KIB, LARGEST_PART_BYTES, MIB, PART_BYTES, PARTS, READ_BYTES
from data_reader.remote import Range

_WINDOW_BYTES = 64 * MIB
_UNIT = 64 * KIB


class Matrix(Protocol):
    layout: str

    def oversized_chunk(self) -> int:
        """What the memory must hold for one chunk, when this is too much for the read of a feature, else 0."""

    def needed(self, rows: Array) -> float:
        """About how many bytes of the file one feature of these cells needs."""

    def feature(self, at: int, rows: Array) -> Array:
        """The numbers of one feature, for each of the rows."""


class SparseByFeature:
    layout = "by_feature"

    def __init__(self, hdf5: Hdf5, group: h5py.Group, cells: int, features: int) -> None:
        self._hdf5, self._cells = hdf5, cells
        self._starts, self._indices, self._data = _stored(hdf5, group, features)
        self._stored = (group["indptr"], self._indices, self._data)

    def oversized_chunk(self) -> int:
        return max(self._hdf5.oversized_chunk(data) for data in self._stored)

    def needed(self, rows: Array) -> float:
        return 0  # Only the numbers of the feature, which no file of a possible size has above the bound.

    def feature(self, at: int, rows: Array) -> Array:
        first, end = (int(n) for n in self._starts()[at : at + 2])
        cells = within(self._hdf5.load(self._indices, (first, end)), 0, self._cells - 1)
        numbers = self._hdf5.load(self._data, (first, end))
        found = np.zeros(self._cells, dtype=numbers.dtype)
        np.add.at(found, cells, numbers)
        out: Array = found[rows]
        return out


class SparseByCell:
    """A feature needs each stored number of the cells, thus the read goes through them in windows."""

    layout = "by_cell"

    def __init__(self, hdf5: Hdf5, group: h5py.Group, cells: int, features: int) -> None:
        self._hdf5, self._features = hdf5, features
        self._starts, self._indices, self._data = _stored(hdf5, group, cells)
        self._unit = self._indices.chunks[0] if self._indices.chunks else _UNIT
        self._stored = (group["indptr"], self._indices, self._data)

    def oversized_chunk(self) -> int:
        # A read takes whole chunks out of HDF5.
        return max(self._hdf5.oversized_chunk(data, copies=1) for data in self._stored)

    def needed(self, rows: Array) -> float:
        stored = sum(d.id.get_storage_size() for d in (self._indices, self._data))
        if stored <= PART_BYTES:
            return stored
        starts = self._starts()
        units = self._units(starts[rows], starts[rows + 1])
        return len(units) * stored / math.ceil(len(self._indices) / self._unit)

    def feature(self, at: int, rows: Array) -> Array:
        low, high = int(rows.min()), int(rows.max()) + 1
        starts = self._starts()[low : high + 1]
        units = self._units(starts[rows - low], starts[rows - low + 1])
        # What is stored after the last pointer belongs to no cell, and can be anything.
        length = int(self._starts()[-1])
        both = (self._indices, self._data)

        def spans(some: Array) -> list[Range]:
            return [s for a, b in _runs(some) for d in both for s in self._hdf5.spans(d, ((a * self._unit, min(b * self._unit, length)),))]

        found = np.zeros(high - low, dtype=self._data.dtype)
        for window in _windows(self._hdf5, units, spans, self._unit * max(d.dtype.itemsize for d in both)):
            for a, b in _runs(window):
                box = ((a * self._unit, min(b * self._unit, length)),)
                places = np.flatnonzero(checked(self._hdf5.held(self._indices, box), 0, self._features - 1) == at)
                stored = places + box[0][0]
                mine = (stored >= starts[0]) & (stored < starts[-1])
                if mine.any():
                    numbers = self._hdf5.held(self._data, box)[places[mine]]
                    np.add.at(found, np.searchsorted(starts, stored[mine], side="right") - 1, numbers)
        out: Array = found[rows - low]
        return out

    def _units(self, starts: Array, ends: Array) -> Array:
        """The pieces of the stored numbers that hold a number of these cells."""
        held = ends > starts
        change = np.zeros(math.ceil(len(self._indices) / self._unit) + 1, dtype=np.int64)
        np.add.at(change, starts[held] // self._unit, 1)
        np.add.at(change, (ends[held] - 1) // self._unit + 1, -1)
        return np.flatnonzero(np.cumsum(change) > 0)


class Dense:
    layout = "dense"

    def __init__(self, hdf5: Hdf5, data: h5py.Dataset, cell_axis: int) -> None:
        if data.dtype.kind not in "biuf":
            raise ReadError("unsupported", "layout")
        self._hdf5, self._data, self._axis = hdf5, data, cell_axis
        step = data.dtype.itemsize * (data.shape[1] if cell_axis == 0 else 1)
        self._unit = data.chunks[cell_axis] if data.chunks else max(1, _UNIT // max(1, step))
        self._unit_bytes: float | None = None

    def oversized_chunk(self) -> int:
        return self._hdf5.oversized_chunk(self._data)

    def needed(self, rows: Array) -> float:
        stored = self._data.id.get_storage_size()
        if stored <= PART_BYTES:
            return float(stored)
        if self._unit_bytes is None:
            units = np.arange(math.ceil(self._data.shape[self._axis] / self._unit))
            self._unit_bytes = total(self._spans(0, units)) / len(units)
        return len(np.unique(rows // self._unit)) * self._unit_bytes

    def feature(self, at: int, rows: Array) -> Array:
        low, high = int(rows.min()), int(rows.max()) + 1
        found = np.zeros(high - low, dtype=self._data.dtype)
        for window in _windows(self._hdf5, np.unique(rows // self._unit), lambda some: self._spans(at, some)):
            for a, b in _runs(window):
                first, end = max(low, a * self._unit), min(high, b * self._unit)
                found[first - low : end - low] = self._hdf5.held(self._data, self._box(at, first, end)).ravel()
        out: Array = found[rows - low]
        return out

    def _box(self, at: int, first: int, end: int) -> tuple[tuple[int, int], ...]:
        cells, feature = (first, end), (at, at + 1)
        return (cells, feature) if self._axis == 0 else (feature, cells)

    def _spans(self, at: int, units: Array) -> list[Range]:
        cells = self._data.shape[self._axis]
        return [s for a, b in _runs(units) for s in self._hdf5.spans(self._data, self._box(at, a * self._unit, min(b * self._unit, cells)))]


def part_of(rows: Array, part: int, parts: int) -> Array:
    return rows[part * len(rows) // parts : (part + 1) * len(rows) // parts]


def parts_of(matrix: Matrix, rows: Array) -> int:
    """How many reads one feature of these cells needs, or 0 when they are too many."""
    if matrix.oversized_chunk():
        return 0
    needed = matrix.needed(rows)
    if needed > PARTS * LARGEST_PART_BYTES:
        return 0
    for parts in range(min(PARTS, max(1, math.ceil(needed / PART_BYTES))), PARTS + 1):
        # The need is an estimate from the mean size of a chunk, thus it stays below the bound of a read.
        if all(matrix.needed(part_of(rows, part, parts)) <= READ_BYTES * 3 / 4 for part in range(parts)):
            return parts
    return 0


def _windows(hdf5: Hdf5, units: Array, spans: Callable[[Array], list[Range]], unpacked: int = 1) -> Iterator[Array]:
    """The units in pieces of a few bytes, each with its bytes fetched. A read above the bound is refused before its first piece.

    `unpacked` is what one unit adds to the memory of the read. Units that pack very well are few bytes, and much memory.
    """
    needed = total(spans(units))
    if needed > READ_BYTES:
        raise ReadError("too-large", "source_bytes", needed=needed)
    at_once = max(1, 2 * _WINDOW_BYTES // unpacked)
    for window in np.array_split(units, max(1, math.ceil(needed / _WINDOW_BYTES), math.ceil(len(units) / at_once))):
        hdf5.remote.plan(spans(window))
        yield window


def checked_starts(starts: Array, length: int) -> Array:
    """The place of the first stored number of each row, and the end of the last one.

    A wrong one can be in order with its neighbors, thus a read of one row also needs the check of all of them.
    """
    found = within(starts, 0, length)
    if found[0] != 0 or (found[1:] < found[:-1]).any():
        raise ReadError("unsupported", "layout")
    return found


def _stored(hdf5: Hdf5, group: h5py.Group, rows: int) -> tuple[Callable[[], Array], h5py.Dataset, h5py.Dataset]:
    """The starts of the rows, and the place and the value of each stored number."""
    indices = vector(group["indices"])
    pointers = vector(group["indptr"], rows + 1)

    @cache
    def starts() -> Array:
        return checked_starts(hdf5.load(pointers), len(indices))

    return starts, indices, vector(group["data"], len(indices), "biuf")


def _runs(units: Array) -> list[tuple[int, int]]:
    """The units as a first and an end for each group with no gap."""
    if not len(units):
        return []
    cuts = np.flatnonzero(np.diff(units) != 1) + 1
    return [(int(some[0]), int(some[-1]) + 1) for some in np.split(units, cuts)]
