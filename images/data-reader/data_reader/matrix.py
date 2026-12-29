"""Some features of a matrix of cells, from each way to store it."""

import math
from collections.abc import Callable, Iterable, Iterator, Sequence
from functools import cache
from typing import NamedTuple, Protocol

import h5py
import numpy as np

from data_reader.errors import ReadError
from data_reader.hdf5 import Array, Hdf5, total, vector, within
from data_reader.limits import KIB, LARGEST_PART_BYTES, MIB, PART_BYTES, PARTS, READ_BYTES
from data_reader.remote import Range

_WINDOW_BYTES = 64 * MIB
_UNIT = 64 * KIB
# The stored numbers that a sparse matrix unpacks at a time. Each takes up to 40 bytes with its place and its cell.
_NUMBERS = 4 << 20
# More do not fit into the time of a read, when it needs each of them.
_MOST_NUMBERS = 1_000_000_000


class Matrix(Protocol):
    layout: str

    def needed(self, rows: Array, places: Sequence[int]) -> float:
        """About how many bytes of the file the features of these cells need."""

    def features(self, places: Sequence[int], rows: Array) -> Array:
        """The numbers of each feature, for each of the rows."""


class Totals(NamedTuple):
    """For each cell, the sum of its numbers, and how many of them are not 0."""

    sums: Array
    counts: Array

    def add(self, cells: Array, numbers: Array) -> None:
        size = len(self.sums)
        self.sums[:] += np.bincount(cells, numbers, size)
        self.counts[:] += np.bincount(cells[numbers != 0], minlength=size)


def no_totals(cells: int) -> Totals:
    if 16 * cells > MIB << 8:
        raise ReadError("too-large", "address_space", needed=16 * cells)
    return Totals(np.zeros(cells), np.zeros(cells, "i8"))


class Places:
    """Refuses a matrix that has one place two times, because its cell would have one gene more than it has.

    It takes the numbers in pieces, and keeps the ones of the last cell and of the last feature for the next piece. This finds each such
    place only in a matrix that is in the order of its cells or of its features, thus it refuses each other one.
    """

    def __init__(self, features: int) -> None:
        self._features, self._last = features, np.empty(0, "i8")
        self._is_by_cell = self._is_by_feature = True

    def add(self, cells: Array, features: Array) -> None:
        if not len(cells):
            return
        places = np.concatenate([self._last, cells * self._features + features])
        by_cell, by_feature = np.divmod(places, self._features)
        self._is_by_cell &= bool((by_cell[1:] >= by_cell[:-1]).all())
        self._is_by_feature &= bool((by_feature[1:] >= by_feature[:-1]).all())
        if not self._is_by_cell and not self._is_by_feature:
            raise ReadError("unsupported", "layout")
        if (places[1:] <= places[:-1]).any():
            in_order = np.sort(places)
            if (in_order[1:] == in_order[:-1]).any():
                raise ReadError("unsupported", "layout")
        self._last = places[(by_cell == by_cell[-1]) | (by_feature == by_feature[-1])]


class SparseByFeature:
    layout = "by_feature"

    def __init__(self, hdf5: Hdf5, group: h5py.Group, cells: int, features: int) -> None:
        self._hdf5, self._cells = hdf5, cells
        self._starts, self._indices, self._data = _stored(hdf5, group, features)

    def needed(self, rows: Array, places: Sequence[int]) -> float:
        return 0  # Only the numbers of the feature, which no file of a possible size has above the bound.

    def features(self, places: Sequence[int], rows: Array) -> Array:
        return np.stack([self._feature(at, rows) for at in places])

    def _feature(self, at: int, rows: Array) -> Array:
        first, end = (int(n) for n in self._starts()[at : at + 2])
        cells = within(self._hdf5.load(self._indices, (first, end)), 0, self._cells - 1)
        numbers = self._hdf5.load(self._data, (first, end))
        found = np.zeros(self._cells, dtype=numbers.dtype)
        np.add.at(found, cells, numbers)
        out: Array = found[rows]
        return out


class SparseByCell:
    """A feature needs each stored number of the cells, thus the read goes through them in windows, one time for all features."""

    layout = "by_cell"

    def __init__(self, hdf5: Hdf5, group: h5py.Group, cells: int, features: int) -> None:
        self._hdf5, self._features = hdf5, features
        self._starts, self._indices, self._data = _stored(hdf5, group, cells)
        self._unit = self._indices.chunks[0] if self._indices.chunks else _UNIT

    def needed(self, rows: Array, places: Sequence[int]) -> float:
        stored = sum(d.id.get_storage_size() for d in (self._indices, self._data))
        if stored <= PART_BYTES:
            return stored
        starts = self._starts()
        units = self._units(starts[rows], starts[rows + 1])
        return len(units) * stored / math.ceil(len(self._indices) / self._unit)

    def features(self, places: Sequence[int], rows: Array) -> Array:
        kept, back = np.unique(rows, return_inverse=True)
        starts = self._starts()
        units = self._units(starts[kept], starts[kept + 1])
        # What is stored after the last pointer belongs to no cell, and can be anything.
        length = int(starts[-1])
        both = (self._indices, self._data)

        def spans(some: Array) -> list[Range]:
            return [s for a, b in _runs(some) for d in both for s in self._hdf5.spans(d, ((a * self._unit, min(b * self._unit, length)),))]

        found = np.zeros((len(places), len(kept)), dtype=self._data.dtype)
        for window in _windows(self._hdf5, units, spans):
            for a, b in self._pieces(window):
                self._add(found, places, starts, kept, (a * self._unit, min(b * self._unit, length)))
        return in_order(found, back)

    def _add(self, found: Array, places: Sequence[int], starts: Array, kept: Array, piece: Range) -> None:
        """Add the stored numbers of one piece. A piece can take most of the memory, thus its arrays must end before the next one starts."""
        features = within(self._hdf5.held(self._indices, (piece,)), 0, self._features - 1)
        numbers: Array | None = None
        for found_of, at in zip(found, places, strict=True):
            held = np.flatnonzero(features == at)
            at_of, mine = places_in(kept, np.searchsorted(starts, held + piece[0], side="right") - 1)
            if mine.any():
                numbers = self._hdf5.held(self._data, (piece,)) if numbers is None else numbers
                np.add.at(found_of, at_of[mine], numbers[held[mine]])

    def totals(self, held: Array) -> Totals:
        """The totals of each cell over the features that `held` marks."""
        starts, found, places = self._starts(), no_totals(len(self._starts()) - 1), Places(self._features)
        both, length = (self._indices, self._data), int(starts[-1])
        count = math.ceil(length / self._unit)
        if length > _MOST_NUMBERS or count > _NUMBERS:
            raise ReadError("too-large", "address_space", needed=length)
        units = np.arange(count)

        def box(a: int, b: int) -> tuple[Range]:
            return ((a * self._unit, min(b * self._unit, length)),)

        def spans(some: Array) -> list[Range]:
            return [span for a, b in _runs(some) for data in both for span in self._hdf5.spans(data, box(a, b))]

        for window in _windows(self._hdf5, units, spans):
            for a, b in self._pieces(window):
                [(first, end)] = box(a, b)
                features = within(self._hdf5.held(self._indices, box(a, b)), 0, self._features - 1)
                cells = np.searchsorted(starts, np.arange(first, end), side="right") - 1
                places.add(cells, features)
                mine = held[features]
                found.add(cells[mine], self._hdf5.held(self._data, box(a, b))[mine])
        return found

    def _pieces(self, window: Array) -> Iterator[tuple[int, int]]:
        step = max(1, _NUMBERS // self._unit)
        for first, end in _runs(window):
            for at in range(first, end, step):
                yield at, min(at + step, end)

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
        # With no pieces, the file has row after row, and a row of a file by cell has each feature.
        self._features_together = data.chunks[1 - cell_axis] if data.chunks else (data.shape[1] if cell_axis == 0 else 1)
        self._unit_bytes: float | None = None

    def needed(self, rows: Array, places: Sequence[int]) -> float:
        stored = self._data.id.get_storage_size()
        if stored <= PART_BYTES:
            return float(stored)
        if self._unit_bytes is None:
            units = np.arange(math.ceil(self._data.shape[self._axis] / self._unit))
            self._unit_bytes = total(self._spans(0, units)) / len(units)
        apart = len({at // self._features_together for at in places})
        return min(float(stored), len(np.unique(rows // self._unit)) * self._unit_bytes * apart)

    def features(self, places: Sequence[int], rows: Array) -> Array:
        kept, back = np.unique(rows, return_inverse=True)
        found = np.zeros((len(places), len(kept)), dtype=self._data.dtype)
        cells = self._data.shape[self._axis]

        def spans(units: Array) -> list[Range]:
            # Two features can be in the same bytes, which the window fetches one time.
            return _without_overlap(span for at in places for span in self._spans(at, units))

        for window in _windows(self._hdf5, np.unique(kept // self._unit), spans):
            for a, b in _runs(window):
                first, end = a * self._unit, min(b * self._unit, cells)
                mine = slice(*np.searchsorted(kept, (first, end)))
                for found_of, at in zip(found, places, strict=True):
                    found_of[mine] = self._hdf5.held(self._data, self._box(at, first, end)).ravel()[kept[mine] - first]
        return in_order(found, back)

    def _box(self, at: int, first: int, end: int) -> tuple[tuple[int, int], ...]:
        cells, feature = (first, end), (at, at + 1)
        return (cells, feature) if self._axis == 0 else (feature, cells)

    def _spans(self, at: int, units: Array) -> list[Range]:
        cells = self._data.shape[self._axis]
        return [s for a, b in _runs(units) for s in self._hdf5.spans(self._data, self._box(at, a * self._unit, min(b * self._unit, cells)))]


def places_in(kept: Array, rows: Array) -> tuple[Array, Array]:
    """The place of each row in the kept rows, which are in order, and whether it is one of them."""
    at = np.minimum(np.searchsorted(kept, rows), len(kept) - 1)
    return at, kept[at] == rows


def in_order(found: Array, back: Array) -> Array:
    """The columns in the order of the question. Nearly each question has its rows in order, and a copy takes the memory two times."""
    if found.shape[1] == len(back) and (np.diff(back) == 1).all():
        return found
    out: Array = found[:, back]
    return out


def part_of(rows: Array, part: int, parts: int) -> Array:
    return rows[part * len(rows) // parts : (part + 1) * len(rows) // parts]


def parts_of(matrix: Matrix, rows: Array, places: Sequence[int]) -> int:
    """How many reads the features of these cells need, or 0 when they are too many."""
    needed = matrix.needed(rows, places)
    if needed > PARTS * LARGEST_PART_BYTES:
        return 0
    for parts in range(min(PARTS, max(1, math.ceil(needed / PART_BYTES))), PARTS + 1):
        # The need is an estimate from the mean size of a chunk, thus it stays below the bound of a read.
        if all(matrix.needed(part_of(rows, part, parts), places) <= READ_BYTES * 3 / 4 for part in range(parts)):
            return parts
    return 0


def _windows(hdf5: Hdf5, units: Array, spans: Callable[[Array], list[Range]]) -> Iterator[Array]:
    """The units in pieces of a few bytes, each with its bytes fetched. A read above the bound is refused before its first piece."""
    needed = total(spans(units))
    if needed > READ_BYTES:
        raise ReadError("too-large", "source_bytes", needed=needed)
    for window in np.array_split(units, max(1, math.ceil(needed / _WINDOW_BYTES))):
        hdf5.remote.plan(spans(window))
        yield window


def _without_overlap(spans: Iterable[Range]) -> list[Range]:
    out: list[Range] = []
    for start, end in sorted(spans):
        if out and start < out[-1][1]:
            out[-1] = (out[-1][0], max(out[-1][1], end))
        else:
            out.append((start, end))
    return out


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
