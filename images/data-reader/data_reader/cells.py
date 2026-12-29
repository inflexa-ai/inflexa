"""The viewer of cells: its reads of a study. `cells_hdf5` and `cells_r` make a study from a file."""

import json
from collections.abc import Callable, Sequence
from dataclasses import dataclass, field
from typing import Any, NamedTuple

import numpy as np

from data_reader.aggregate import aggregate
from data_reader.errors import ReadError
from data_reader.hdf5 import Array
from data_reader.limits import FEATURE_NAMES
from data_reader.matrix import Matrix, part_of, parts_of
from data_reader.report import Report
from data_reader.request import Read, Region
from data_reader.table import ColumnKind, Groups, Names, grouped
from data_reader.wire import binary, number

_AXES = {"umap": "UMAP", "tsne": "t-SNE", "pca": "PC"}


class Column(NamedTuple):
    # None: an entry of the file that is no column.
    kind: Callable[[], ColumnKind | None]
    load: Callable[[], Groups | Array]
    # The scale of a drawing of the values: asinh(value / cofactor).
    cofactor: int | None = None


class Index(NamedTuple):
    """The column with the name of each cell."""

    name: str
    load: Callable[[], list[str]]


# Two parts are never equal, thus a part can be a key.
@dataclass(eq=False)
class Part:
    """Cells that have one order: an annotated matrix, or one of the modalities or maps of a file whose cells differ."""

    count: int
    prefix: str = ""
    # The coordinates of the cells in the first two columns. A name of a request finds only these maps, and never a path of the file.
    maps: dict[str, Callable[[], Array]] = field(default_factory=dict)
    # The names of the two axes of a map that has better ones than its own name and a number.
    axes: dict[str, tuple[str, str]] = field(default_factory=dict)
    columns: dict[str, Column] = field(default_factory=dict)
    index: Index | None = None
    features: Callable[[], Names] = lambda: Names([], [])
    feature_count: int = 0
    matrix: Matrix | None = None
    # For each cell of the file, its row in this part, or -1. None: the same rows.
    where: Array | None = None

    def rows(self, rows: Array) -> Array:
        return rows if self.where is None else self.where[rows]


class Study(NamedTuple):
    format: str
    cells: int
    parts: list[Part]


class Place(NamedTuple):
    """A feature: its matrix, and its place there."""

    part: Part
    at: int


class Cells:
    def __init__(self, study: Study, report: Report) -> None:
        self._report = report
        report.format, self.count, self._parts = study
        report.cells = self.count
        # The cells of a modality are not the cells of the file.
        self._index = next((part.index for part in self._parts if part.index and not part.prefix), None)
        report.layout = next((part.matrix.layout for part in self._parts if part.matrix), "none")

    def answer(self, read: Read) -> bytes:
        if read.kind in ("rows", "tiles", "scans", "spectrum", "ion", "contacts"):
            raise ReadError("not_found", "name")
        if read.kind == "features":
            return json.dumps({"names": self._search(read.name)}).encode()
        if read.kind == "aggregate":
            if read.table is not None:
                raise ReadError("not_found", "name")
            return json.dumps(aggregate(self, read)).encode()
        rows, matching = self._rows(read.region, read.limit)
        self._report.matching, self._report.shown = matching, len(rows)
        counts = {"cells": self.count, "matching": matching, "shown": len(rows)}
        match read.kind:
            case "facts":
                return json.dumps({"viewer": "cells", **counts, **self._facts(rows)}).encode()
            case "map":
                x, y = self.map(read.name)
                return binary(counts, {"x": x[rows], "y": y[rows]})
            case "column":
                column = self.column(read.name, rows)
                if isinstance(column, Groups):
                    return binary({**counts, "names": column.names}, {"codes": number(column.codes)})
                return binary(counts, {"values": number(column)})
            case "feature":
                return binary(counts, {"values": number(self._feature(read.name, rows, read.part))})
            case _:
                raise ReadError("not_found", "name")

    def _rows(self, region: Region | None, limit: int) -> tuple[Array, int]:
        """The cells that each read with this region and this limit gives, and the count of the cells to choose from."""
        if region is None:
            return _spread(self.count, limit), self.count
        # The client has the coordinates as f4, thus the rectangle compares with these values.
        x, y = (axis.astype("f8") for axis in self.map(region.map))
        inside = np.flatnonzero((x >= region.x[0]) & (x <= region.x[1]) & (y >= region.y[0]) & (y <= region.y[1]))
        return inside[_spread(len(inside), limit)], len(inside)

    def _facts(self, rows: Array) -> dict[str, Any]:
        columns: dict[str, dict[str, Any]] = {}
        for part in self._parts:
            for name, column in part.columns.items():
                if kind := column.kind():
                    scale = {"cofactor": column.cofactor} if column.cofactor else {}
                    columns.setdefault(part.prefix + name, {"kind": kind, **scale})
        return {
            "features": sum(part.feature_count for part in self._parts),
            "featureParts": self._feature_parts(rows),
            # `column` finds a column first, thus the name of the index then does not give the names of the cells.
            "index": self._index.name if self._index and self._index.name not in columns else None,
            "maps": [{"name": part.prefix + name, "axes": _axes(part, name)} for part in self._parts for name in part.maps],
            "columns": [{"name": name, **told} for name, told in columns.items()],
        }

    def map(self, name: str) -> tuple[Array, Array]:
        for part in self._parts:
            if load := part.maps.get(name.removeprefix(part.prefix)) if name.startswith(part.prefix) else None:
                both = load().astype("<f4")
                return (both[:, 0], both[:, 1]) if part.where is None else (_take(both[:, 0], part.where), _take(both[:, 1], part.where))
        raise ReadError("not_found", "name")

    def has_column(self, name: str) -> bool:
        """Whether `column` finds the name. A feature can have the same one."""
        return bool(self._index and name == self._index.name) or any(
            (column := part.columns.get(name.removeprefix(part.prefix))) is not None and column.kind() is not None
            for part in self._parts
            if name.startswith(part.prefix)
        )

    def column(self, name: str, rows: Array) -> Groups | Array:
        for part in self._parts:
            column = part.columns.get(name.removeprefix(part.prefix)) if name.startswith(part.prefix) else None
            if column is None or not column.kind():
                continue
            values = column.load()
            if isinstance(values, Groups):
                return Groups(_take(values.codes, part.rows(rows), missing=-1), values.names)
            return _take(values, part.rows(rows))
        if self._index and name == self._index.name:
            names = self._index.load()
            # Nearly each cell has its own name, thus the names of the other cells can be too large for the answer.
            return grouped([names[row] for row in rows.tolist()])
        raise ReadError("not_found", "name")

    def _feature_parts(self, rows: Array) -> int:
        """One count for each feature of the file, thus the largest need of its matrices."""
        parts = [parts_of(part.matrix, _present(part.rows(rows)), (0,)) for part in self._parts if part.matrix]
        return 0 if 0 in parts else max(parts, default=0)

    def parts(self, rows: Array, places: Sequence[Place]) -> int:
        """How many reads these features of these cells need."""
        most = 1
        for part in self._parts:
            if part.matrix and (mine := [place.at for place in places if place.part is part]):
                local = _present(part.rows(rows))
                parts = parts_of(part.matrix, local, mine)
                if not parts:
                    raise ReadError("too-large", "source_bytes", needed=round(part.matrix.needed(local, mine)))
                most = max(most, parts)
        return most

    def _feature(self, name: str, rows: Array, asked: int) -> Array:
        place = self.place(name)
        parts = self._feature_parts(rows) or self.parts(rows, [place])
        if asked >= parts:
            raise ReadError("bad_request", "form")
        numbers: Array = self.features([place], part_of(rows, asked, parts))[0]
        return numbers

    def place(self, name: str) -> Place:
        for part in self._parts:
            if part.matrix and name.startswith(part.prefix):
                at = _place(part.features(), name.removeprefix(part.prefix))
                if at is not None:
                    return Place(part, at)
        raise ReadError("not_found", "name")

    def features(self, places: Sequence[Place], rows: Array) -> list[Array]:
        """The numbers of each feature for each of the rows. A matrix gives all its features in one pass."""
        found: dict[Place, Array] = {}
        for part in self._parts:
            if part.matrix and (mine := [place for place in places if place.part is part]):
                local = part.rows(rows)
                present = _present(local)
                if not len(present):
                    found |= {place: np.full(len(local), np.nan, dtype="f4") for place in mine}
                    continue
                numbers = part.matrix.features([place.at for place in mine], present)
                if len(present) < len(local):
                    whole = np.full((len(mine), len(local)), np.nan, dtype="f4" if numbers.dtype == "f4" else "f8")
                    whole[:, local >= 0] = numbers
                    numbers = whole
                found |= zip(mine, numbers, strict=True)
        return [found[place] for place in places]

    def _search(self, text: str) -> list[str]:
        text = text.casefold()
        found: set[tuple[int, str]] = set()
        for part in self._parts:
            shown, forms = part.features()
            for name, *others in zip(shown, *forms, strict=True):
                texts = [form.casefold() for form in (part.prefix + name, name, *others)]
                if any(text in form for form in texts):
                    rank = 0 if text in texts else 1 if any(form.startswith(text) for form in texts) else 2
                    found.add((rank, part.prefix + name))
        return [name for _, name in sorted(found)[:FEATURE_NAMES]]


def _axes(part: Part, name: str) -> dict[str, str]:
    if named := part.axes.get(name):
        return dict(zip("xy", named, strict=True))
    base = name.removeprefix("X_")
    base = _AXES.get(base.casefold(), base)
    return {"x": f"{base} 1", "y": f"{base} 2"}


def _spread(count: int, limit: int) -> Array:
    shown = min(count, limit)
    # This is i * count // shown. A file can declare a count that overflows in that form.
    whole, rest = divmod(count, max(1, shown))
    places = np.arange(shown, dtype=np.int64)
    return places * whole + places * rest // max(1, shown)


def _present(rows: Array) -> Array:
    return rows[rows >= 0]


def _take(values: Array, rows: Array, missing: float = np.nan) -> Array:
    """The values of the rows, with the missing value for a row of -1."""
    absent = rows < 0
    if not absent.any():
        return values[rows]
    if not len(values):
        return np.full(len(rows), missing, dtype=values.dtype if missing == -1 else "f4")
    taken = values[np.where(absent, 0, rows)]
    return np.where(absent, taken.dtype.type(-1) if missing == -1 else np.float32(np.nan), taken)


def _place(names: Names, name: str) -> int | None:
    return next((form.index(name) for form in names.forms if name in form), None)
