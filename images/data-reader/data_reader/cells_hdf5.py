"""A study of cells from each layout of HDF5."""

from collections.abc import Callable, Iterable
from functools import partial
from typing import Any

import h5py
import numpy as np

from data_reader import table
from data_reader.cells import Column, Part, Study
from data_reader.errors import ReadError
from data_reader.hdf5 import Array, Hdf5, is_vector, vector, within
from data_reader.matrix import Dense, Matrix, SparseByCell, SparseByFeature
from data_reader.table import Groups, Names

_SYMBOLS = ("gene_symbols", "gene_symbol", "feature_name", "gene_name", "gene_names", "symbol")
_SPARSE: dict[str, type[SparseByCell | SparseByFeature]] = {"csr_matrix": SparseByCell, "csc_matrix": SparseByFeature}
_IDS = ("gene_ids", "gene_id", "feature_id", "ensembl_id")


def opened(hdf5: Hdf5) -> Study:
    file = hdf5.file
    if _is_group(file, "mod") and _is_group(file, "obs"):
        return _mudata(hdf5, file)
    if _is_group(file, "obs") and _is_group(file, "var"):
        part = _anndata(hdf5, file)
        return Study("h5ad", part.count, [part])
    if _is_group(file, "col_attrs") and _is_group(file, "row_attrs") and isinstance(file.get("matrix"), h5py.Dataset):
        part = _loom(hdf5, file)
        return Study("loom", part.count, [part])
    if _is_group(file, "matrix") and _is_group(file["matrix"], "features"):
        part = _tenx(hdf5, file["matrix"])
        return Study("10x", part.count, [part])
    if _is_group(file, "assays") and _is_group(file, "meta.data") and isinstance(file.get("cell.names"), h5py.Dataset):
        part = _seurat(hdf5, file)
        return Study("h5seurat", part.count, [part])
    raise ReadError("unsupported", "layout")


def _anndata(hdf5: Hdf5, file: h5py.Group) -> Part:
    cells, features = file["obs"], file["var"]
    shape = (table.length(cells[_index(cells)]), table.length(features[_index(features)]))
    matrix: Matrix | None = None
    stored = file.get("X")
    if isinstance(stored, h5py.Dataset) and stored.shape:
        _same(stored.shape, shape)
        matrix = Dense(hdf5, stored, 0)
    elif isinstance(stored, h5py.Group):
        _same(stored.attrs["shape"], shape)
        layout = _SPARSE.get(_word(stored.attrs["encoding-type"]))
        if layout is None:
            raise ReadError("unsupported", "layout")
        matrix = layout(hdf5, stored, *shape)
    return Part(
        count=shape[0],
        maps=_maps(hdf5, file["obsm"], shape[0]) if _is_group(file, "obsm") else {},
        columns=_columns_of(hdf5, cells, shape[0]),
        features=lambda: _feature_names(hdf5, features, shape[1], _index(features), _SYMBOLS, _IDS),
        feature_count=shape[1],
        matrix=matrix,
    )


def _mudata(hdf5: Hdf5, file: h5py.File) -> Study:
    count = table.length(file["obs"][_index(file["obs"])])
    parts = []
    for name in _in_order(file["mod"], "mod-order"):
        part = _anndata(hdf5, file["mod"][name])
        part.prefix = f"{name}:"
        # A row of the modality for each cell of the file, from 1. 0 is a cell that the modality does not have.
        part.where = within(hdf5.load(vector(file["obsmap"][name], count)), 0, part.count) - 1
        parts.append(part)
    maps = _maps(hdf5, file["obsm"], count) if _is_group(file, "obsm") else {}
    return Study("h5mu", count, [*parts, Part(count=count, columns=_columns_of(hdf5, file["obs"], count), maps=maps)])


def _loom(hdf5: Hdf5, file: h5py.File) -> Part:
    features, cells = file["matrix"].shape
    names = file["row_attrs"]
    index = next((name for name in ("Accession", "var_names", "Gene") if name in names), None)
    return Part(
        count=cells,
        maps=_maps(hdf5, file["col_attrs"], cells),
        columns=_columns(hdf5, file["col_attrs"], cells, (name for name in file["col_attrs"] if name not in ("CellID", "obs_names"))),
        features=lambda: _feature_names(hdf5, names, features, index, ("Gene", *_SYMBOLS), _IDS) if index else Names([], []),
        feature_count=features,
        matrix=Dense(hdf5, file["matrix"], 1),
    )


def _tenx(hdf5: Hdf5, group: h5py.Group) -> Part:
    features, cells = (int(size) for size in within(hdf5.load(vector(group["shape"], 2)), 0, 1 << 62))
    return Part(
        count=cells,
        features=lambda: _feature_names(hdf5, group["features"], features, "id", ("name",), ()),
        feature_count=features,
        matrix=SparseByCell(hdf5, group, cells, features),
    )


def _seurat(hdf5: Hdf5, file: h5py.File) -> Part:
    cells = table.length(file["cell.names"])
    about, assay = file["meta.data"], file["assays"][_word(file.attrs["active.assay"])]
    features = table.length(assay["features"])
    stored = next((assay[name] for name in ("data", "counts") if name in assay), None)
    matrix: Matrix | None = None
    if isinstance(stored, h5py.Group):
        _same(stored.attrs["dims"], (features, cells))
        matrix = SparseByCell(hdf5, stored, cells, features)
    elif isinstance(stored, h5py.Dataset):
        # HDF5 has the axes of R in the other order.
        _same(stored.shape, (cells, features))
        matrix = Dense(hdf5, stored, 0)
    index = _index(about) if "_index" in about.attrs else None
    return Part(
        count=cells,
        maps=_seurat_maps(hdf5, file["reductions"], cells) if _is_group(file, "reductions") else {},
        columns={name: _seurat_column(hdf5, about[name], cells) for name in _in_order(about, "colnames") if name != index},
        features=lambda: table.names(table.text(hdf5, assay["features"]), None, []),
        feature_count=features,
        matrix=matrix,
    )


def _seurat_maps(hdf5: Hdf5, reductions: h5py.Group, cells: int) -> dict[str, Callable[[], Array]]:
    """The reductions with a place for each cell. A reduction of some cells does not say which ones, thus it is no map."""

    def load(data: h5py.Dataset) -> Array:
        both: Array = hdf5.load(data, (0, 2)).T
        return both

    found = {name: group.get("cell.embeddings") for name, group in reductions.items() if isinstance(group, h5py.Group)}
    return {
        name: partial(load, data)
        for name, data in found.items()
        if isinstance(data, h5py.Dataset) and data.ndim == 2 and data.shape[0] >= 2 and data.shape[1] == cells and data.dtype.kind in "iuf"
    }


def _seurat_column(hdf5: Hdf5, node: h5py.Group | h5py.Dataset, count: int) -> Column:
    def kind() -> table.ColumnKind | None:
        if isinstance(node, h5py.Group):
            return "groups" if is_vector(node.get("values"), count) and is_vector(node.get("levels"), kinds="OS") else None
        if "s3class" in node.attrs:
            # Another class changes what the numbers mean.
            return "groups" if _word(node.attrs["s3class"]) == "logical" and is_vector(node, count) else None
        return table.kind(node, count)

    def load() -> Groups | Array:
        if isinstance(node, h5py.Group):
            return table.factor(hdf5.load(node["values"]), table.text(hdf5, node["levels"]))
        if "s3class" in node.attrs:
            flags = hdf5.load(node)
            # SeuratDisk writes a missing logical value as 2.
            return table.flags(np.where(flags == 2, table.MISSING_IN_R, flags))
        values = table.column(hdf5, node, None)
        return table.integers(values) if node.dtype.kind in "iu" and not isinstance(values, Groups) else values

    return Column(kind, load)


def _feature_names(hdf5: Hdf5, group: h5py.Group, count: int, index: str, symbols: tuple[str, ...], ids: tuple[str, ...]) -> Names:
    def read(name: str) -> list[str]:
        # The place of a name in its list is the place of the feature in the matrix.
        if table.length(group[name]) != count:
            raise ReadError("unsupported", "layout")
        return table.text(hdf5, group[name])

    def first(names: tuple[str, ...]) -> list[str] | None:
        return next((read(name) for name in names if name in group and name != index), None)

    others = first(ids)
    return table.names(read(index), first(symbols), [others] if others else [])


def _is_group(parent: h5py.Group, name: str) -> bool:
    return isinstance(parent.get(name), h5py.Group)


def _word(value: Any) -> str:
    # R has no single value, thus its attributes are arrays.
    if isinstance(value, np.ndarray) and value.size == 1:
        value = value.item()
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


def _columns_of(hdf5: Hdf5, group: h5py.Group, count: int) -> dict[str, Column]:
    """The columns of a table of AnnData."""
    names = (name for name in _in_order(group, "column-order") if name not in (_index(group), "__categories"))
    return _columns(hdf5, group, count, names)


def _columns(hdf5: Hdf5, group: h5py.Group, count: int, names: Iterable[str]) -> dict[str, Column]:
    def column(name: str) -> Column:
        return Column(
            lambda: table.kind(group[name], count, _categories(group, name)),
            lambda: table.column(hdf5, group[name], _categories(group, name)),
        )

    return {name: column(name) for name in names}


def _maps(hdf5: Hdf5, group: h5py.Group, count: int) -> dict[str, Callable[[], Array]]:
    return {
        name: partial(hdf5.load, data, (0, count), (0, 2))
        for name, data in group.items()
        if isinstance(data, h5py.Dataset) and data.ndim == 2 and data.shape[0] == count and data.shape[1] >= 2 and data.dtype.kind in "iuf"
    }


def _same(shape: Any, expected: tuple[int, ...]) -> None:
    if tuple(int(size) for size in shape) != expected:
        raise ReadError("unsupported", "layout")
