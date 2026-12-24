"""The names and the columns of an annotated matrix, from each layout that AnnData and Loom write."""

from collections import Counter
from collections.abc import Iterable, Sequence
from typing import Literal, NamedTuple, TypeGuard

import h5py
import numpy as np

from data_reader.hdf5 import Array, Field, Hdf5, is_vector, vector, within

ColumnKind = Literal["groups", "values"]

# The kinds of an array that can name things: categories can be numbers too.
_NAMES = "biufOSU"
# R stores a missing integer, logical value, or code of a factor as the smallest i4.
MISSING_IN_R = -(1 << 31)


# The names that a table of features gives to its symbols and to its other names.
SYMBOLS = ("gene_symbols", "gene_symbol", "feature_name", "gene_name", "gene_names", "symbol")
IDS = ("gene_ids", "gene_id", "feature_id", "ensembl_id")


# A column is one array, or a group of them: codes with their categories, or values with a mask.
type Node = h5py.Dataset | Field | h5py.Group | dict[str, h5py.Dataset | Field]


class Groups(NamedTuple):
    codes: Array
    names: list[str]


class Names(NamedTuple):
    """The names of the features: the one to show for each, and each list that finds a feature."""

    shown: list[str]
    forms: list[list[str]]


def names(index: list[str], symbols: list[str] | None, others: Iterable[list[str]]) -> Names:
    """A symbol that more than one feature has cannot find its feature again, thus such a feature shows its name in the index."""
    if symbols is None:
        return Names(index, [index, *others])
    seen, taken = Counter(symbols), set(index)
    shown = [
        symbol if not name or (symbol and seen[symbol] == 1 and symbol not in taken) else name
        for symbol, name in zip(symbols, index, strict=True)
    ]
    return Names(shown, [index, symbols, *others])


def length(node: Node) -> int:
    """The count of entries of a column."""
    return int((node if isinstance(node, h5py.Dataset | Field) else node["codes"] if _has_codes(node) else node["values"]).shape[0])


def kind(node: Node, count: int) -> ColumnKind | None:
    """What a column has for each entry, or None when it is no column."""
    if isinstance(node, h5py.Group | dict):
        if _has_codes(node):
            return "groups" if is_vector(node["codes"], count) and is_list(node["categories"]) else None
        masked = {"values", "mask"} <= node.keys() and isinstance(node["values"], h5py.Dataset) and is_vector(node["mask"], count, "b")
        return kind(node["values"], count) if masked else None
    if not is_vector(node, count, _NAMES):
        return None
    return "groups" if node.dtype.kind in "bOSU" else "values"


def text(hdf5: Hdf5, node: Node) -> list[str]:
    """Text from a plain array, from values with a mask, or from categories. A missing entry is empty."""
    if isinstance(node, h5py.Dataset | Field):
        values = [hdf5.load(node).item()] if _is_one_text(node) else hdf5.load(vector(node, kinds=_NAMES)).tolist()
        return [value.decode("utf-8", "replace") if isinstance(value, bytes) else str(value) for value in values]
    if _has_codes(node):
        groups = _coded(hdf5, node["codes"], node["categories"])
        return [groups.names[code] if code >= 0 else "" for code in groups.codes.tolist()]
    values = text(hdf5, node["values"])
    return ["" if absent else value for value, absent in zip(values, hdf5.load(vector(node["mask"], len(values), "b")), strict=True)]


def column(hdf5: Hdf5, node: Node) -> Groups | Array:
    """A whole column, which has a kind."""
    if isinstance(node, h5py.Group | dict):
        if _has_codes(node):
            return _coded(hdf5, node["codes"], node["categories"])
        if node["values"].dtype.kind in "OSU":
            return grouped(text(hdf5, node))
        values, absent = column(hdf5, node["values"]), hdf5.load(node["mask"])
        if isinstance(values, Groups):
            return Groups(np.where(absent, np.int8(-1), values.codes), values.names)
        return np.where(absent, np.nan, values)
    if node.dtype.kind == "b":
        return Groups(hdf5.load(node).astype("i1"), ["False", "True"])
    return grouped(text(hdf5, node)) if node.dtype.kind in "OSU" else hdf5.load(node)


def is_list(node: object) -> bool:
    """Whether a node can hold the names of groups."""
    return is_vector(node, kinds=_NAMES) or _is_one_text(node)


def _is_one_text(node: object) -> TypeGuard[h5py.Dataset]:
    """Before AnnData 0.7, a list with one entry can be stored as the entry."""
    return isinstance(node, h5py.Dataset) and node.shape == () and h5py.check_string_dtype(node.dtype) is not None


def _has_codes(node: h5py.Group | dict[str, h5py.Dataset | Field]) -> bool:
    return "codes" in node and "categories" in node


def _coded(hdf5: Hdf5, node: object, categories: h5py.Dataset) -> Groups:
    names = text(hdf5, categories)
    codes = hdf5.load(vector(node))
    # The code -1 is an entry with no group.
    return Groups(within(codes, -1, len(names) - 1).astype(_smallest(len(names))), names)


def grouped(values: list[str]) -> Groups:
    # Loom has no missing text, thus its writers use an empty one.
    names = sorted({value for value in values if value})
    codes = {name: code for code, name in enumerate(names)} | {"": -1}
    return Groups(np.fromiter((codes[value] for value in values), dtype=_smallest(len(names)), count=len(values)), names)


def factor(codes: Array, levels: Sequence[str | None]) -> Groups:
    """A factor of R, whose codes start at 1. A missing entry can also have a level of its own, which has no name."""
    names: list[str] = []
    places: list[int] = []
    for level in levels:
        places.append(-1 if level is None else len(names))
        if level is not None:
            names.append(level)
    # The last place is for the code -1.
    places.append(-1)
    return Groups(np.array(places)[_present(codes, 1, len(levels))].astype(_smallest(len(names))), names)


def flags(values: Array) -> Groups:
    """The logical values of R."""
    return Groups(_present(values, 0, 1).astype("i1"), ["False", "True"])


def _present(values: Array, low: int, high: int) -> Array:
    """The values from 0, and -1 for the one number that R uses for a missing entry."""
    found, held = np.full(len(values), -1, dtype="i8"), values != MISSING_IN_R
    found[held] = within(values[held], low, high) - low
    return found


def integers(values: Array) -> Array:
    """The integers of R, with NaN for a missing one."""
    absent = values == MISSING_IN_R
    return np.where(absent, np.nan, values) if absent.any() else values


def _smallest(count: int) -> str:
    return "i1" if count <= 128 else "i2" if count <= 32768 else "i4"
