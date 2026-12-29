"""A study of cells from an object of R: Seurat from version 3, or SingleCellExperiment."""

from collections.abc import Callable, Sequence
from functools import partial

import numpy as np

from data_reader import table
from data_reader.cells import Column, Index, Part, Study
from data_reader.hdf5 import Array, within
from data_reader.limits import KEPT_BYTES
from data_reader.matrix import Matrix, checked_starts, in_order, places_in
from data_reader.objects import Matrix as Shape
from data_reader.objects import classes, frame, groups_or_values, matrix, meaning, named, slot, texts
from data_reader.r import INTEGER, LAYERS, LOGICAL, OBJECT, REAL, TEXT, RFile, unsupported
from data_reader.r import Part as Object
from data_reader.table import Names

# The slot with the numbers of the genes. Only a read of a gene needs it.
NUMBERS = "assays"
# No read needs these slots, and they can be larger than the numbers of the genes.
NEVER_NEEDED = frozenset(("scale.data", "graphs", "neighbors", "images", "tools"))

# R gives the names of the cells no name of their own.
_INDEX = "cell.names"
_WINDOW = 1 << 22


def studies(file: RFile) -> list[Object]:
    found = [part for _, part in file.objects() if part.kind == OBJECT]
    return [part for part in found if classes(file, part) in (["Seurat"], ["SingleCellExperiment"])]


def opened(file: RFile, study: Object) -> Study:
    make = _seurat if classes(file, study) == ["Seurat"] else _experiment
    parts = make(file, study)
    if file.size_with(NUMBERS) > KEPT_BYTES:
        for part in parts:
            part.matrix = None
    return Study(file.format, parts[0].count, parts)


class SparseInMemory:
    """The columns of the matrix are cells."""

    layout = "by_cell"

    def __init__(self, file: RFile, stored: Object, features: int, cells: int) -> None:
        self._file, self._stored, self._features, self._cells = file, stored, features, cells

    def needed(self, rows: Array, places: Sequence[int]) -> float:
        return 0  # The whole file is in memory.

    def features(self, places: Sequence[int], rows: Array) -> Array:
        pointers, indices, numbers = (slot(self._stored, name) for name in ("p", "i", "x"))
        if (
            pointers.count != self._cells + 1
            or indices.count != numbers.count
            or (pointers.kind, indices.kind, numbers.kind) != (INTEGER, INTEGER, REAL)
        ):
            raise unsupported()
        starts = checked_starts(self._file.numbers(pointers), indices.count)
        features, values = self._file.view(indices), self._file.view(numbers)
        kept, back = np.unique(rows, return_inverse=True)
        found = np.zeros((len(places), len(kept)))
        for first in range(0, int(starts[-1]), _WINDOW):
            window = within(features[first : min(first + _WINDOW, int(starts[-1]))], 0, self._features - 1)
            for found_of, at in zip(found, places, strict=True):
                held = np.flatnonzero(window == at) + first
                at_of, mine = places_in(kept, np.searchsorted(starts, held, side="right") - 1)
                np.add.at(found_of, at_of[mine], values[held[mine]])
        return in_order(found, back)


class DenseInMemory:
    """R stores the genes of one cell together."""

    layout = "dense"

    def __init__(self, file: RFile, stored: Object, features: int, cells: int) -> None:
        self._file, self._stored, self._shape = file, stored, (cells, features)

    def needed(self, rows: Array, places: Sequence[int]) -> float:
        return 0

    def features(self, places: Sequence[int], rows: Array) -> Array:
        numbers = self._file.view(self._stored).reshape(self._shape)[np.ix_(rows, places)].T
        return table.integers(numbers.astype("i4")) if self._stored.kind == INTEGER else numbers.astype("f8")


def _numbers(file: RFile, stored: Object | None) -> Matrix | None:
    """The numbers of a layer, or None when they are not in this file or have a form that the reader does not know."""
    size = matrix(file, stored) if stored else None
    if stored is None or size is None or stored.dropped == LAYERS:
        return None
    if stored.kind in (REAL, INTEGER):
        return DenseInMemory(file, stored, size.rows, size.columns)
    if classes(file, stored) == ["dgCMatrix"]:
        return SparseInMemory(file, stored, size.rows, size.columns)
    return None


def _columns(file: RFile, columns: list[tuple[str, Object]], count: int) -> dict[str, Column]:
    def kind(part: Object) -> table.ColumnKind | None:
        means = meaning(file, part)
        if part.count != count or "dim" in (part.attributes or {}) or means == "other":
            return None
        return "values" if means in ("integer", "integer64", "number") else "groups"

    return {name: Column(partial(kind, part), partial(groups_or_values, file, part)) for name, part in columns}


def _maps(file: RFile, reductions: dict[str, Object]) -> dict[str, tuple[Callable[[], Array], Shape]]:
    """The matrices that can be a map, each with its size and names."""

    def load(stored: Object, size: Shape) -> Array:
        both: Array = file.view(stored).reshape(size.columns, size.rows)[:2].T.astype("f8")
        return np.where(both == table.MISSING_IN_R, np.nan, both) if stored.kind == INTEGER else both

    found: dict[str, tuple[Callable[[], Array], Shape]] = {}
    for name, stored in reductions.items():
        size = matrix(file, stored) if stored.kind in (REAL, INTEGER) else None
        if size and size.columns >= 2:
            found[name] = (partial(load, stored, size), size)
    return found


def _where(names: list[str], cells: list[str]) -> Array | None:
    """For each cell of the study its place in the names, or -1. None: they are the same."""
    if names == cells:
        return None
    places = {name: at for at, name in enumerate(names)}
    if len(places) != len(names) or len(set(cells)) != len(cells):
        raise unsupported()
    return np.fromiter((places.get(cell, -1) for cell in cells), dtype=np.int64, count=len(cells))


def _seurat(file: RFile, study: Object) -> list[Part]:
    about = frame(file, slot(study, "meta.data"))
    if about is None or about.names is None:
        raise unsupported()
    cells = texts(file, about.names)
    parts = [Part(count=len(cells), columns=_columns(file, about.columns, len(cells)), index=Index(_INDEX, lambda: cells))]
    embeddings = {name: slot(found, "cell.embeddings") for name, found in named(file, slot(study, "reductions")).items()}
    for name, (load, size) in _maps(file, embeddings).items():
        # Names decide which cells a map has. Without them, the reader cannot know.
        if size.row_names:
            parts.append(Part(count=size.rows, maps={name: load}, where=_where(texts(file, size.row_names), cells)))
    [active] = texts(file, slot(study, "active.assay"))
    assay = named(file, slot(study, "assays"))[active]
    parts.append((_assay_of_layers if "layers" in (assay.attributes or {}) else _assay)(file, assay, cells))
    return parts


def _assay(file: RFile, assay: Object, cells: list[str]) -> Part:
    """The older kind of assay, whose layers are slots. A layer that the object does not have is empty."""
    for name in ("data", "counts"):
        stored = slot(assay, name)
        size = matrix(file, stored)
        if size and size.row_names and size.column_names:
            features = texts(file, size.row_names)
            return _genes(features, _numbers(file, stored), _where(texts(file, size.column_names), cells), size.columns)
    raise unsupported()


def _assay_of_layers(file: RFile, assay: Object, cells: list[str]) -> Part:
    """The newer kind of assay. Two tables of flags say which features and which cells each layer has."""
    layers = named(file, slot(assay, "layers"))
    # A normalized layer in parts has a name for each part, and then the counts are not a replacement.
    name = "data" if any(layer.split(".")[0] == "data" for layer in layers) else "counts"
    stored = layers.get(name)
    size = matrix(file, stored) if stored else None
    if size is None:
        features = matrix(file, slot(assay, "features"))
        return _genes(texts(file, features.row_names) if features and features.row_names else [], None, None, len(cells))
    of_layer = [_names_of(file, slot(assay, kind), name) for kind in ("features", "cells")]
    if [len(names) for names in of_layer] != [size.rows, size.columns]:
        raise unsupported()
    return _genes(of_layer[0], _numbers(file, stored), _where(of_layer[1], cells), size.columns)


def _names_of(file: RFile, flags: Object, layer: str) -> list[str]:
    size = matrix(file, flags)
    if flags.kind != LOGICAL or size is None or size.row_names is None or size.column_names is None:
        raise unsupported()
    held = within(file.numbers(flags), 0, 1).reshape(size.columns, size.rows)[texts(file, size.column_names).index(layer)]
    return [name for name, has in zip(texts(file, size.row_names), held, strict=True) if has]


def _genes(features: list[str], numbers: Matrix | None, where: Array | None, cells: int) -> Part:
    return Part(count=cells, features=lambda: table.names(features, None, []), feature_count=len(features), matrix=numbers, where=where)


def _experiment(file: RFile, study: Object) -> list[Part]:
    """The parts of this object have the same cells in the same order, and R gives them the names of the object."""
    about = frame(file, slot(study, "colData"))
    if about is None:
        raise unsupported()
    layers = named(file, slot(study, "assays", "data", "listData"))
    stored = layers.get("logcounts", layers.get("counts"))
    sizes = [size for layer in layers.values() if (size := matrix(file, layer))]
    if any(size.columns != about.rows or size.rows != sizes[0].rows for size in sizes):
        raise unsupported()
    inner = named(file, slot(study, "int_colData", "listData"))
    maps = _maps(file, named(file, slot(inner["reducedDims"], "listData")) if "reducedDims" in inner else {})
    genes = _names_of_rows(study, sizes[0] if sizes else None)
    # The numbers can be in another file, and then only the names say how many genes there are.
    count = sizes[0].rows if sizes else genes.count if genes else 0
    return [
        Part(
            count=about.rows,
            columns=_columns(file, about.columns, about.rows),
            index=Index(_INDEX, partial(texts, file, about.names)) if about.names else None,
            maps={name: load for name, (load, size) in maps.items() if size.rows == about.rows},
            features=lambda: _names_of_genes(file, study, genes, count) if genes else Names([], []),
            feature_count=count,
            matrix=_numbers(file, stored),
        )
    ]


def _names_of_rows(study: Object, size: Shape | None) -> Object | None:
    places = [("rowRanges", "partitioning", "NAMES"), ("rowRanges", "ranges", "NAMES"), ("NAMES",)]
    found = [_slot_or_none(study, names) for names in places]
    return next((part for part in (*found, size and size.row_names) if part and part.kind == TEXT), None)


def _names_of_genes(file: RFile, study: Object, index: Object, count: int) -> Names:
    """The names of the rows, with the symbols that the table of the rows can have."""
    if index.count != count:
        raise unsupported()
    # The table of the rows is with their ranges, when the object has ranges.
    about = frame(file, slot((study.attributes or {}).get("rowRanges") or study, "elementMetadata"))
    columns = {name.casefold(): part for name, part in reversed(about.columns)} if about else {}

    def first(names: tuple[str, ...]) -> list[str] | None:
        wanted = (columns[name] for name in names if name in columns)
        return next((texts(file, part) for part in wanted if part.kind == TEXT and part.count == count), None)

    others = first(("id", *table.IDS))
    return table.names(texts(file, index), first(table.SYMBOLS), [others] if others else [])


def _slot_or_none(part: Object, names: tuple[str, ...]) -> Object | None:
    for name in names:
        found = (part.attributes or {}).get(name)
        if found is None:
            return None
        part = found
    return part
