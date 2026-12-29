"""The viewer of contacts: a part of the map of a genome, from the files of `cooler` (COOL and MCOOL)."""

import json
from typing import Any, NamedTuple

import h5py
import numpy as np

from data_reader import table
from data_reader.errors import ReadError
from data_reader.hdf5 import Array, Hdf5, vector, within
from data_reader.limits import CONTACTS
from data_reader.report import Report
from data_reader.request import Pairs, Read
from data_reader.wire import binary

_HALF = "symmetric-upper"
_MODES = (_HALF, "square")
# The contacts of one piece of a read, each with two numbers of up to 8 bytes.
_PIECE = 4_000_000


def format_of(file: h5py.File) -> str | None:
    """The format by the groups of the file, because an old file does not name it."""
    if isinstance(file.get("resolutions"), h5py.Group):
        return "mcool"
    return "cool" if {"chroms", "bins", "pixels", "indexes"} <= file.keys() else None


class _Grid(NamedTuple):
    """The bins of one resolution."""

    group: h5py.Group
    size: int
    bins: int
    # The first bin of each sequence, and the end of the last one.
    starts: Array
    names: list[str]
    lengths: Array

    @property
    def is_balanced(self) -> bool:
        return "weight" in self.group["bins"]

    @property
    def is_half(self) -> bool:
        mode = self.group.attrs.get("storage-mode", _HALF)
        if mode not in _MODES:
            raise ReadError("unsupported", "layout")
        return bool(mode == _HALF)


class Contacts:
    def __init__(self, hdf5: Hdf5, form: str, report: Report) -> None:
        self._hdf5 = hdf5
        report.format = form
        groups = [hdf5.file] if form == "cool" else list(hdf5.file["resolutions"].values())
        self._grids = sorted((self._grid(group) for group in groups), key=lambda grid: grid.size)
        first = self._grids[0]
        if any(grid.names != first.names or not np.array_equal(grid.lengths, first.lengths) for grid in self._grids):
            raise ReadError("unsupported", "layout")

    def answer(self, read: Read) -> bytes:
        match read.kind:
            case "facts":
                return self._facts()
            case "contacts" if read.level < len(self._grids):
                return self._part(self._grids[read.level], read)
            case "pairs" if isinstance(read.about, Pairs) and read.about.resolution < len(self._grids):
                grid = self._grids[read.about.resolution]
                return json.dumps({"parts": [self._pair(grid, *part) for part in read.about.parts]}).encode()
            case _:
                raise ReadError("not_found", "name")

    def _facts(self) -> bytes:
        resolutions = [{"size": grid.size, "bins": grid.bins, "balanced": grid.is_balanced} for grid in self._grids]
        first = self._grids[0]
        sequences = [{"name": name, "length": length} for name, length in zip(first.names, first.lengths.tolist(), strict=True)]
        return json.dumps({"viewer": "contacts", "resolutions": resolutions, "sequences": sequences}).encode()

    def _grid(self, group: h5py.Group) -> _Grid:
        # The bins of the fragments of an enzyme have no size.
        size = int(group.attrs["bin-size"]) if str(group.attrs.get("bin-size")).isdecimal() else 0
        if size < 1:
            raise ReadError("unsupported", "layout")
        names = table.text(self._hdf5, vector(group["chroms/name"], kinds="OSU"))
        lengths = within(self._hdf5.load(vector(group["chroms/length"], len(names))), 1, 1 << 40)
        starts = np.concatenate([[0], np.cumsum(-(-lengths // size))])
        stored = self._hdf5.load(vector(group["indexes/chrom_offset"], len(names) + 1))
        # The client finds a place in the genome from the lengths alone.
        if not np.array_equal(starts, stored) or len(group["bins/start"]) != starts[-1]:
            raise ReadError("unsupported", "layout")
        return _Grid(group, size, int(starts[-1]), starts, names, lengths)

    def _part(self, grid: _Grid, read: Read) -> bytes:
        if read.balanced and not grid.is_balanced:
            raise ReadError("not_found", "name")
        values = self._values(grid, read.x, read.y)
        if read.balanced:
            values *= self._weights(grid, read.x, read.y)
        height, width = values.shape
        return binary({"columns": width, "rows": height}, {"values": values.astype("<f4").ravel()})

    def _pair(self, grid: _Grid, columns: tuple[int, int], rows: tuple[int, int]) -> dict[str, Any]:
        """The contacts between two places. The two halves of a map are the same contacts, thus each one counts one time."""
        values = self._values(grid, columns, rows)
        row, column = np.arange(*rows)[:, None], np.arange(*columns)
        kept = np.ones(values.shape, "?")
        if grid.is_half:
            # A contact below the diagonal is here two times when its other half is in this part too.
            kept = (row <= column) | (row < columns[0]) | (row >= columns[1]) | (column < rows[0]) | (column >= rows[1])
        told: dict[str, Any] = {
            "values": int(np.count_nonzero(kept)),
            "filled": int(np.count_nonzero(values[kept])),
            "sum": float(values[kept].sum()),
        }
        told["highest"] = _highest(np.where(kept, values, -np.inf), rows, columns)
        told["balanced"] = None
        if grid.is_balanced:
            values *= self._weights(grid, columns, rows)
            good = kept & np.isfinite(values)
            told["balanced"] = {
                "values": int(np.count_nonzero(good)),
                "mean": float(values[good].mean()) if good.any() else None,
                "highest": _highest(np.where(good, values, -np.inf), rows, columns),
            }
        return told

    def _weights(self, grid: _Grid, columns: tuple[int, int], rows: tuple[int, int]) -> Array:
        weights = vector(grid.group["bins/weight"], grid.bins, "f")
        product: Array = self._hdf5.load(weights, rows)[:, None] * self._hdf5.load(weights, columns)
        return product

    def _values(self, grid: _Grid, columns: tuple[int, int], rows: tuple[int, int]) -> Array:
        if max(columns[1], rows[1]) > grid.bins:
            raise ReadError("not_found", "name")
        width, height = columns[1] - columns[0], rows[1] - rows[0]
        if width * height > CONTACTS:
            raise ReadError("too-large", "answer_size", needed=4 * width * height)
        for first, end in (columns, rows):
            # A bin is at the place that its number tells, from the start of its sequence.
            at = np.arange(first, end)
            sequence = np.searchsorted(grid.starts, at, side="right") - 1
            start = (at - grid.starts[sequence]) * grid.size
            told = {"chrom": sequence, "start": start, "end": np.minimum(start + grid.size, grid.lengths[sequence])}
            for name, expected in told.items():
                if not np.array_equal(self._hdf5.load(vector(grid.group["bins"][name], grid.bins), (first, end)), expected):
                    raise ReadError("unsupported", "layout")
        values = np.zeros((height, width))
        self._add(grid, rows, columns, values)
        if grid.is_half:
            # The file has only the contacts whose column is not before their row.
            self._add(grid, columns, rows, values.T)
        return values

    def _add(self, grid: _Grid, rows: tuple[int, int], columns: tuple[int, int], out: Array) -> None:
        """Put the stored contacts of these rows and columns into their places."""
        pixels = grid.group["pixels"]
        places = vector(pixels["bin2_id"])
        counts = vector(pixels["count"], len(places), "iuf")
        starts = within(self._hdf5.load(vector(grid.group["indexes/bin1_offset"], grid.bins + 1), (rows[0], rows[1] + 1)), 0, len(places))
        if (starts[1:] < starts[:-1]).any():
            raise ReadError("unsupported", "layout")
        named = vector(pixels["bin1_id"], len(places))
        # The contacts beside the ones of these rows must be of other rows, or the index would leave some out.
        for beside in (int(starts[0]) - 1, int(starts[-1])):
            if 0 <= beside < len(places) and rows[0] <= self._hdf5.load(named, (beside, beside + 1))[0] < rows[1]:
                raise ReadError("unsupported", "layout")
        taken, is_taken = 0, np.zeros(out.shape, "?")
        for first in range(int(starts[0]), int(starts[-1]), _PIECE):
            box = (first, min(first + _PIECE, int(starts[-1])))
            row = np.searchsorted(starts, np.arange(*box), side="right") - 1
            if not np.array_equal(self._hdf5.load(named, box), row + rows[0]):
                raise ReadError("unsupported", "layout")
            column = within(self._hdf5.load(places, box), 0, grid.bins - 1)
            if grid.is_half and (column < row + rows[0]).any():
                raise ReadError("unsupported", "layout")
            mine = np.flatnonzero((column >= columns[0]) & (column < columns[1]))
            at = (row[mine], column[mine] - columns[0])
            out[at], is_taken[at] = self._hdf5.load(counts, box)[mine], True
            taken += len(mine)
        # One contact that comes two times.
        if np.count_nonzero(is_taken) != taken:
            raise ReadError("unsupported", "layout")


def _highest(values: Array, rows: tuple[int, int], columns: tuple[int, int]) -> dict[str, Any] | None:
    """The largest value above 0, with its bins."""
    row, column = np.unravel_index(int(np.argmax(values)), values.shape)
    value = float(values[row, column])
    return {"column": columns[0] + int(column), "row": rows[0] + int(row), "value": value} if value > 0 else None
