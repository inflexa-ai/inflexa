"""The viewer of cells: its reads, for each format that holds an annotated matrix of cells."""

import json
from collections.abc import Callable
from dataclasses import dataclass, field
from typing import Any

import h5py
import numpy as np

from data_reader import table
from data_reader.errors import ReadError
from data_reader.hdf5 import Array, Hdf5, vector, within
from data_reader.limits import FEATURE_NAMES
from data_reader.matrix import Dense, Matrix, SparseByCell, SparseByFeature, part_of, parts_of
from data_reader.report import Report
from data_reader.request import Read, Region
from data_reader.table import Groups, Names
from data_reader.wire import binary, number

_AXES = {"umap": "UMAP", "tsne": "t-SNE", "pca": "PC"}
_SYMBOLS = ("gene_symbols", "gene_symbol", "feature_name", "gene_name", "gene_names", "symbol")
_SPARSE: dict[str, type[SparseByCell | SparseByFeature]] = {"csr_matrix": SparseByCell, "csc_matrix": SparseByFeature}
_IDS = ("gene_ids", "gene_id", "feature_id", "ensembl_id")


@dataclass
class Part:
    """The cells of one annotated matrix. A file of more than one modality has one part for each."""

    count: int
    prefix: str = ""
    maps: dict[str, h5py.Dataset] = field(default_factory=dict)
    columns: h5py.Group | None = None
    # The names of the columns. A name of a request finds only these, and never a path of the file.
    column_names: list[str] = field(default_factory=list)
    features: Callable[[], Names] = lambda: Names([], [])
    feature_count: int = 0
    matrix: Matrix | None = None
    # For each cell of the file, its row in this part, or -1. None: the same rows.
    where: Array | None = None

    def rows(self, rows: Array) -> Array:
        return rows if self.where is None else self.where[rows]


class Cells:
    def __init__(self, hdf5: Hdf5, report: Report) -> None:
        self._hdf5 = hdf5
        self._report = report
        report.format, self._count, self._parts = self._open(hdf5.file)
        report.cells = self._count
        report.layout = next((part.matrix.layout for part in self._parts if part.matrix), "none")

    def answer(self, read: Read) -> bytes:
        if read.kind == "features":
            return json.dumps({"names": self._search(read.name)}).encode()
        rows, matching = self._rows(read.region, read.limit)
        self._report.matching, self._report.shown = matching, len(rows)
        counts = {"cells": self._count, "matching": matching, "shown": len(rows)}
        match read.kind:
            case "facts":
                return json.dumps({"viewer": "cells", **counts, **self._facts(rows)}).encode()
            case "map":
                x, y = self._map(read.name)
                return binary(counts, {"x": x[rows], "y": y[rows]})
            case "column":
                column = self._column(read.name, rows)
                if isinstance(column, Groups):
                    return binary({**counts, "names": column.names}, {"codes": number(column.codes)})
                return binary(counts, {"values": number(column)})
            case "feature":
                return binary(counts, {"values": number(self._feature(read.name, rows, read.part))})

    def _rows(self, region: Region | None, limit: int) -> tuple[Array, int]:
        """The cells that each read with this region and this limit gives, and the count of the cells to choose from."""
        if region is None:
            return _spread(self._count, limit), self._count
        # The client has the coordinates as f4, thus the rectangle compares with these values.
        x, y = (axis.astype("f8") for axis in self._map(region.map))
        inside = np.flatnonzero((x >= region.x[0]) & (x <= region.x[1]) & (y >= region.y[0]) & (y <= region.y[1]))
        return inside[_spread(len(inside), limit)], len(inside)

    def _facts(self, rows: Array) -> dict[str, Any]:
        columns: dict[str, str] = {}
        for part in self._parts:
            for name in part.column_names:
                if kind := self._kind(part, name):
                    columns.setdefault(part.prefix + name, kind)
        return {
            "features": sum(part.feature_count for part in self._parts),
            "featureParts": self._feature_parts(rows),
            "maps": [{"name": part.prefix + name, "axes": _axes(name)} for part in self._parts for name in part.maps],
            "columns": [{"name": name, "kind": kind} for name, kind in columns.items()],
        }

    def _map(self, name: str) -> tuple[Array, Array]:
        for part in self._parts:
            if data := part.maps.get(name.removeprefix(part.prefix)) if name.startswith(part.prefix) else None:
                both = self._hdf5.load(data, (0, part.count), (0, 2)).astype("<f4")
                return (both[:, 0], both[:, 1]) if part.where is None else (_take(both[:, 0], part.where), _take(both[:, 1], part.where))
        raise ReadError("not_found", "name")

    def _kind(self, part: Part, name: str) -> table.ColumnKind | None:
        assert part.columns is not None  # noqa: S101 - a part with names of columns has their group
        return table.kind(part.columns[name], part.count, _categories(part.columns, name))

    def _column(self, name: str, rows: Array) -> Groups | Array:
        for part in self._parts:
            key = name.removeprefix(part.prefix)
            if part.columns is None or not name.startswith(part.prefix) or key not in part.column_names or not self._kind(part, key):
                continue
            column = table.column(self._hdf5, part.columns[key], _categories(part.columns, key))
            if isinstance(column, Groups):
                return Groups(_take(column.codes, part.rows(rows), missing=-1), column.names)
            return _take(column, part.rows(rows))
        raise ReadError("not_found", "name")

    def _feature_parts(self, rows: Array) -> int:
        """One count for the file, thus the largest need of its matrices."""
        parts = [parts_of(part.matrix, _present(part.rows(rows))) for part in self._parts if part.matrix]
        return 0 if 0 in parts else max(parts, default=0)

    def _feature(self, name: str, rows: Array, asked: int) -> Array:
        for part in self._parts:
            if part.matrix is None or not name.startswith(part.prefix):
                continue
            at = _place(part.features(), name.removeprefix(part.prefix))
            if at is None:
                continue
            parts = self._feature_parts(rows)
            if parts == 0:
                needed = max(part.matrix.needed(_present(part.rows(rows))) for part in self._parts if part.matrix)
                raise ReadError("too-large", "source_bytes", needed=round(needed))
            if asked >= parts:
                raise ReadError("bad_request", "form")
            local = part.rows(part_of(rows, asked, parts))
            present = _present(local)
            if not len(present):
                return np.full(len(local), np.nan, dtype="f4")
            numbers = part.matrix.feature(at, present)
            if len(present) == len(local):
                return numbers
            out = np.full(len(local), np.nan, dtype="f4" if numbers.dtype == "f4" else "f8")
            out[local >= 0] = numbers
            return out
        raise ReadError("not_found", "name")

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

    # The formats

    def _open(self, file: h5py.File) -> tuple[str, int, list[Part]]:
        if _is_group(file, "mod") and _is_group(file, "obs"):
            return "h5mu", *self._mudata(file)
        if _is_group(file, "obs") and _is_group(file, "var"):
            part = self._anndata(file)
            return "h5ad", part.count, [part]
        if _is_group(file, "col_attrs") and _is_group(file, "row_attrs") and isinstance(file.get("matrix"), h5py.Dataset):
            part = self._loom(file)
            return "loom", part.count, [part]
        if _is_group(file, "matrix") and _is_group(file["matrix"], "features"):
            part = self._tenx(file["matrix"])
            return "10x", part.count, [part]
        raise ReadError("unsupported", "layout")

    def _anndata(self, file: h5py.Group) -> Part:
        cells, features = file["obs"], file["var"]
        shape = (table.length(cells[_index(cells)]), table.length(features[_index(features)]))
        matrix: Matrix | None = None
        stored = file.get("X")
        if isinstance(stored, h5py.Dataset) and stored.shape:
            _same(stored.shape, shape)
            matrix = Dense(self._hdf5, stored, 0)
        elif isinstance(stored, h5py.Group):
            _same(stored.attrs["shape"], shape)
            layout = _SPARSE.get(_word(stored.attrs["encoding-type"]))
            if layout is None:
                raise ReadError("unsupported", "layout")
            matrix = layout(self._hdf5, stored, *shape)
        return Part(
            count=shape[0],
            maps=_maps(file["obsm"], shape[0]) if _is_group(file, "obsm") else {},
            columns=cells,
            column_names=[name for name in _in_order(cells, "column-order") if name not in (_index(cells), "__categories")],
            features=lambda: self._feature_names(features, shape[1], _index(features), _SYMBOLS, _IDS),
            feature_count=shape[1],
            matrix=matrix,
        )

    def _mudata(self, file: h5py.File) -> tuple[int, list[Part]]:
        count = table.length(file["obs"][_index(file["obs"])])
        parts = []
        for name in _in_order(file["mod"], "mod-order"):
            part = self._anndata(file["mod"][name])
            part.prefix = f"{name}:"
            # A row of the modality for each cell of the file, from 1. 0 is a cell that the modality does not have.
            part.where = within(self._hdf5.load(vector(file["obsmap"][name], count)), 0, part.count) - 1
            parts.append(part)
        whole = Part(count=count, columns=file["obs"], maps=_maps(file["obsm"], count) if _is_group(file, "obsm") else {})
        whole.column_names = [name for name in _in_order(file["obs"], "column-order") if name not in (_index(file["obs"]), "__categories")]
        return count, [*parts, whole]

    def _loom(self, file: h5py.File) -> Part:
        features, cells = file["matrix"].shape
        names = file["row_attrs"]
        index = next((name for name in ("Accession", "var_names", "Gene") if name in names), None)
        return Part(
            count=cells,
            maps=_maps(file["col_attrs"], cells),
            columns=file["col_attrs"],
            column_names=[name for name in file["col_attrs"] if name not in ("CellID", "obs_names")],
            features=lambda: self._feature_names(names, features, index, ("Gene", *_SYMBOLS), _IDS) if index else Names([], []),
            feature_count=features,
            matrix=Dense(self._hdf5, file["matrix"], 1),
        )

    def _tenx(self, group: h5py.Group) -> Part:
        features, cells = (int(size) for size in within(self._hdf5.load(vector(group["shape"], 2)), 0, 1 << 62))
        return Part(
            count=cells,
            features=lambda: self._feature_names(group["features"], features, "id", ("name",), ()),
            feature_count=features,
            matrix=SparseByCell(self._hdf5, group, cells, features),
        )

    def _feature_names(self, group: h5py.Group, count: int, index: str, symbols: tuple[str, ...], ids: tuple[str, ...]) -> Names:
        def read(name: str) -> list[str]:
            # The place of a name in its list is the place of the feature in the matrix.
            if table.length(group[name]) != count:
                raise ReadError("unsupported", "layout")
            return table.text(self._hdf5, group[name])

        def first(names: tuple[str, ...]) -> list[str] | None:
            return next((read(name) for name in names if name in group and name != index), None)

        others = first(ids)
        return table.names(read(index), first(symbols), [others] if others else [])


def _is_group(parent: h5py.Group, name: str) -> bool:
    return isinstance(parent.get(name), h5py.Group)


def _word(value: Any) -> str:
    return value.decode() if isinstance(value, bytes) else str(value)


def _index(group: h5py.Group) -> str:
    return _word(group.attrs["_index"])


def _in_order(group: h5py.Group, attribute: str) -> list[str]:
    """The names in the group, first the ones that the file puts in an order."""
    names = list(group)
    order = {_word(name): place for place, name in enumerate(group.attrs.get(attribute, ()))}
    return sorted(names, key=lambda name: order.get(name, len(order)))


def _categories(columns: h5py.Group, name: str) -> h5py.Dataset | None:
    return columns["__categories"].get(name) if _is_group(columns, "__categories") else None


def _maps(group: h5py.Group, count: int) -> dict[str, h5py.Dataset]:
    return {
        name: data
        for name, data in group.items()
        if isinstance(data, h5py.Dataset) and data.ndim == 2 and data.shape[0] == count and data.shape[1] >= 2 and data.dtype.kind in "iuf"
    }


def _axes(name: str) -> dict[str, str]:
    base = name.removeprefix("X_")
    base = _AXES.get(base.casefold(), base)
    return {"x": f"{base} 1", "y": f"{base} 2"}


def _same(shape: Any, expected: tuple[int, ...]) -> None:
    if tuple(int(size) for size in shape) != expected:
        raise ReadError("unsupported", "layout")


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
