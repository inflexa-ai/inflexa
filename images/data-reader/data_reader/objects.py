"""The classes of R that the reader knows: vectors whose class says what their numbers mean, tables, and matrices."""

from typing import Literal, NamedTuple

import numpy as np

from data_reader import table
from data_reader.hdf5 import Array, within
from data_reader.r import INTEGER, LIST, LOGICAL, OBJECT, REAL, TEXT, Part, RFile, unsupported
from data_reader.table import Groups

Meaning = Literal["factor", "flag", "integer", "integer64", "number", "text", "date", "time", "other"]

# The whole class must be here, because each more exact name can change what the numbers mean.
_CLASSES: dict[tuple[str, ...], tuple[Meaning, tuple[int, ...]]] = {
    ("factor",): ("factor", (INTEGER,)),
    ("ordered", "factor"): ("factor", (INTEGER,)),
    ("integer64",): ("integer64", (REAL,)),
    ("Date",): ("date", (REAL, INTEGER)),
    ("IDate", "Date"): ("date", (INTEGER,)),
    ("POSIXct", "POSIXt"): ("time", (REAL, INTEGER)),
}
_PLAIN: dict[int, Meaning] = {LOGICAL: "flag", INTEGER: "integer", REAL: "number", TEXT: "text"}
_DAY = 86_400
# The years 0 to 9999, in seconds from 1970.
_FIRST, _END = -62_167_219_200, 253_402_300_800
MISSING_64 = -(1 << 63)


class Frame(NamedTuple):
    """A `data.frame`, or the `DataFrame` of Bioconductor."""

    rows: int
    names: Part | None
    columns: list[tuple[str, Part]]


class Matrix(NamedTuple):
    rows: int
    columns: int
    row_names: Part | None
    column_names: Part | None


def slot(part: Part, *names: str) -> Part:
    """A slot of an object, or a slot of this slot."""
    for name in names:
        found = (part.attributes or {}).get(name)
        if found is None:
            raise unsupported()
        part = found
    return part


def classes(file: RFile, part: Part) -> list[str]:
    """The names of the class that an object declares, the most exact one first."""
    declared = (part.attributes or {}).get("class")
    return texts(file, declared) if declared else []


def texts(file: RFile, part: Part) -> list[str]:
    return [text or "" for text in file.texts(part)]


def named(file: RFile, part: Part) -> dict[str, Part]:
    """The entries of a list by their names, the first one of each name."""
    found: dict[str, Part] = {}
    for name, entry in _entries(file, part):
        found.setdefault(name, entry)
    return found


def _entries(file: RFile, part: Part) -> list[tuple[str, Part]]:
    items = part.items or []
    if part.kind != LIST or not items:
        return []
    names = texts(file, slot(part, "names"))
    if len(names) != len(items):
        raise unsupported()
    return list(zip(names, items, strict=True))


def frame(file: RFile, part: Part) -> Frame | None:
    found = classes(file, part)
    if part.kind == LIST and "data.frame" in found:
        names = slot(part, "row.names")
        if names.kind == TEXT:
            return Frame(names.count, names, _entries(file, part))
        if names.kind != INTEGER:
            raise unsupported()
        # Rows with no names have only their count here, after a missing integer. It is negative when R made the count itself.
        if names.count == 2 and (pair := file.numbers(names).tolist())[0] == table.MISSING_IN_R:
            if pair[1] == table.MISSING_IN_R:
                raise unsupported()
            return Frame(abs(pair[1]), None, _entries(file, part))
        return Frame(names.count, None if _is_the_count(file, names) else names, _entries(file, part))
    if part.kind == OBJECT and found[:1] in (["DFrame"], ["DataFrame"]):
        names = slot(part, "rownames")
        [count] = _sizes(file, slot(part, "nrows"), 1)
        if names.kind == TEXT and names.count != count:
            raise unsupported()
        return Frame(count, names if names.kind == TEXT else None, _entries(file, slot(part, "listData")))
    return None


def _is_the_count(file: RFile, names: Part) -> bool:
    """Whether the names of the rows are 1, 2, and so on. A filter can write the plain count in this form."""
    if names.sequence:
        return names.sequence == (1, 1)
    return np.array_equal(file.view(names), np.arange(1, names.count + 1, dtype="i4"))


def _sizes(file: RFile, part: Part, count: int) -> list[int]:
    if part.kind != INTEGER or part.count != count:
        raise unsupported()
    sizes: list[int] = within(file.numbers(part), 0, (1 << 31) - 1).tolist()
    return sizes


def matrix(file: RFile, part: Part) -> Matrix | None:
    """The size and the names of a matrix, with its numbers in a vector or in the slots of the package Matrix."""
    size, names = ("Dim", "Dimnames") if part.kind == OBJECT else ("dim", "dimnames")
    attributes = part.attributes or {}
    if size not in attributes or attributes[size].count != 2:
        return None
    rows, columns = _sizes(file, attributes[size], 2)
    if part.kind != OBJECT and rows * columns != part.count:
        raise unsupported()
    both = attributes[names].items if names in attributes else None
    row_names, column_names = (name if name.kind == TEXT else None for name in both) if both and len(both) == 2 else (None, None)
    if (row_names and row_names.count != rows) or (column_names and column_names.count != columns):
        raise unsupported()
    return Matrix(rows, columns, row_names, column_names)


def meaning(file: RFile, part: Part) -> Meaning:
    found = classes(file, part)
    if not found:
        return _PLAIN.get(part.kind, "other")
    means, kinds = _CLASSES.get(tuple(found), ("other", ()))
    return means if part.kind in kinds else "other"


def factor(file: RFile, part: Part) -> Groups:
    return table.factor(file.numbers(part), file.texts(slot(part, "levels")))


def large_integers(file: RFile, part: Part, first: int = 0, end: int | None = None) -> Array:
    """The entries of an `integer64`, which R keeps in the bits of its numbers."""
    if part.sequence:
        raise unsupported()  # The numbers of a sequence are made here, thus they hold no such bits.
    return file.view(part, first, end).view(">i8")


def moments(file: RFile, part: Part, first: int = 0, end: int | None = None) -> list[str | None]:
    """Dates as `2026-01-31`, and times in UTC as `2026-01-31T12:00:00Z`."""
    means = meaning(file, part)
    numbers = file.view(part, first, end).astype("f8")
    if part.kind == INTEGER:
        numbers[numbers == table.MISSING_IN_R] = np.nan
    seconds = np.floor(numbers) * (_DAY if means == "date" else 1)
    known = (seconds >= _FIRST) & (seconds < _END)
    form: Literal["D", "s"] = "D" if means == "date" else "s"
    shown = np.datetime_as_string(np.where(known, seconds, 0).astype("i8").astype("M8[s]").astype(f"M8[{form}]")).tolist()
    zone = "Z" if means == "time" else ""
    # A moment outside of these years has no text of this form.
    other = f"<{classes(file, part)[0]}>"
    return [text + zone if fits else None if absent else other for text, fits, absent in zip(shown, known, np.isnan(numbers), strict=True)]


def groups_or_values(file: RFile, part: Part) -> Groups | Array:
    """A column of the viewer of cells, which has a known meaning."""
    match meaning(file, part):
        case "factor":
            return factor(file, part)
        case "flag":
            return table.flags(file.numbers(part))
        case "text":
            return table.grouped(texts(file, part))
        case "date" | "time":
            return table.grouped([text or "" for text in moments(file, part)])
        case "integer":
            return table.integers(file.numbers(part))
        case "integer64":
            numbers = large_integers(file, part)
            return np.where(numbers == MISSING_64, np.nan, numbers)
        case "number":
            return file.numbers(part)
        case "other":
            raise unsupported()
