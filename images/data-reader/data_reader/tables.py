"""The viewer of tables, and the summary of a file of R that no other viewer can show."""

import datetime as d
import json
import math
from collections import deque
from collections.abc import Callable, Iterable, Iterator, Sequence
from itertools import repeat
from typing import Any, NamedTuple

import numpy as np

from data_reader import objects, table
from data_reader.aggregate import aggregate, refuse
from data_reader.errors import ReadError
from data_reader.hdf5 import Array
from data_reader.limits import ANSWER_BYTES, SUMMARY_ENTRIES
from data_reader.objects import MISSING_64, Meaning, meaning
from data_reader.r import (
    BUILTIN,
    BYTECODE,
    CALL,
    CLOSURE,
    COMPLEX,
    ENVIRONMENT,
    EXPRESSION,
    INTEGER,
    LIST,
    LOGICAL,
    NOTHING,
    OBJECT,
    PAIRS,
    RAW,
    REAL,
    SPECIAL,
    SYMBOL,
    TEXT,
    WIDTHS,
    Part,
    RFile,
)
from data_reader.request import Read
from data_reader.table_cell import EXACT, MISSING

# The bits of the one number that is `NA_real_`, below the bits that each NaN has.
_NA_BITS = 1954
# No column has a shorter description in the facts.
_DESCRIBED_BYTES = len(json.dumps({"name": "", "kind": "text"}))
_TYPES = {
    NOTHING: "NULL",
    LOGICAL: "logical",
    INTEGER: "integer",
    REAL: "double",
    COMPLEX: "complex",
    TEXT: "character",
    RAW: "raw",
    LIST: "list",
    PAIRS: "pairlist",
    EXPRESSION: "expression",
    CALL: "language",
    ENVIRONMENT: "environment",
    **dict.fromkeys((CLOSURE, BYTECODE, SPECIAL, BUILTIN), "function"),
    OBJECT: "S4",
}


class Column(NamedTuple):
    name: str
    part: Part
    # The place of the first row in the part, because a matrix is one vector.
    start: int = 0
    # An entry of a table can also be a matrix or an object.
    one_for_each_row: bool = True


class Table(NamedTuple):
    name: str
    rows: int
    columns: list[Column]


def tables(file: RFile) -> list[Table]:
    found = [_table(file, name, part) for name, part in file.objects()]
    return [one for one in found if one]


class Loaded:
    """A table in memory, as the rows of an answer over groups. `load` gives the kind of the column at a place, and its entries as values of
    JSON."""

    def __init__(
        self, count: int, names: Sequence[str], load: Callable[[int], tuple[str, Iterable[Any]]], *, missing_text: Sequence[str] = MISSING
    ) -> None:
        self.count, self._names, self._load = count, names, load
        self._missing_text = missing_text

    def answer(self, read: Read) -> bytes:
        return json.dumps(aggregate(self, read)).encode()

    def has_column(self, name: str) -> bool:
        return name in self._names

    def column(self, name: str, rows: Array) -> table.Groups | Array:
        kind, cells = self._load(place_of(self._names, name))
        if kind == "text":
            shown = ("" if cell is None else str(cell) for cell in cells)
            return table.grouped(["" if cell in self._missing_text else cell for cell in shown])
        # The texts of the numbers that JSON does not have are the ones of Python too.
        return np.fromiter((math.nan if cell is None else float(cell) for cell in cells), dtype="f8", count=self.count)

    def map(self, name: str) -> tuple[Array, Array]:
        raise ReadError("not_found", "name")

    def place(self, name: str) -> Any:
        raise ReadError("not_found", "name")

    def parts(self, rows: Array, places: Sequence[Any]) -> int:
        return 1

    def features(self, places: Sequence[Any], rows: Array) -> list[Array]:
        return []


def place_of(names: Sequence[str], name: str) -> int:
    """The place of the column with the name. When two columns have it, an answer about one of them can be the wrong one."""
    places = [at for at, other in enumerate(names) if other == name]
    if not places:
        raise ReadError("not_found", "name")
    return places[0] if len(places) == 1 else refuse()


def answer(file: RFile, found: list[Table], read: Read) -> bytes:
    if read.kind == "facts":
        described = [
            {
                "name": one.name,
                "rows": one.rows,
                "columns": [{"name": column.name, "kind": _kind(file, column)} for column in one.columns],
            }
            for one in found
        ]
        return json.dumps({"viewer": "table", "tables": described}).encode()
    if read.kind == "aggregate" and read.table is not None:
        _, rows, columns = found[place_of([one.name for one in found], read.table)]
        return Loaded(
            rows, [column.name for column in columns], lambda at: (_kind(file, columns[at]), _cells(file, columns[at], 0, rows))
        ).answer(read)
    one = next((one for one in found if one.name == read.name), None)
    if read.kind != "rows" or one is None or max(read.columns) >= len(one.columns):
        raise ReadError("not_found", "name")
    return _rows(file, one, read)


def _table(file: RFile, name: str, part: Part) -> Table | None:
    if frame := objects.frame(file, part):
        names, rows = frame.names, frame.rows
        columns = [Column(title, one, 0, one.count == rows and "dim" not in (one.attributes or {})) for title, one in frame.columns]
    elif part.kind in (LOGICAL, INTEGER, REAL, TEXT) and not objects.classes(file, part) and (size := objects.matrix(file, part)):
        if size.columns > ANSWER_BYTES // _DESCRIBED_BYTES:
            raise ReadError("too-large", "answer_size")
        shown = objects.texts(file, size.column_names) if size.column_names else [f"[,{at + 1}]" for at in range(size.columns)]
        columns = [Column(column, part, at * size.rows) for at, column in enumerate(shown)]
        names, rows = size.row_names, size.rows
    else:
        return None
    return Table(name, rows, [Column("", names), *columns] if names else columns)


def _rows(file: RFile, one: Table, read: Read) -> bytes:
    count = max(0, min(read.count, one.rows - read.first))
    return encoded(read, one.rows, zip(*(_cells(file, one.columns[at], read.first, count) for at in read.columns), strict=True))


def encoded(read: Read, total: int, rows: Iterable[Iterable[Any]]) -> bytes:
    """As many of the asked rows as the answer can hold. Only one row more is ever in memory."""
    out: list[list[bytes]] = [[] for _ in read.columns]
    left, given = ANSWER_BYTES - 100 - 3 * len(out), 0
    for row in rows:
        texts = [json.dumps(cell, ensure_ascii=False).encode() for cell in row]
        left -= sum(len(text) + 1 for text in texts)
        if left < 0:
            break
        for column, text in zip(out, texts, strict=True):
            column.append(text)
        given += 1
    if read.first < total and not given:
        raise ReadError("too-large", "answer_size")
    columns = b",".join(b"[" + b",".join(column) + b"]" for column in out)
    return b'{"from":%d,"count":%d,"columns":[%b]}' % (read.first, given, columns)


def _meaning(file: RFile, column: Column) -> Meaning:
    return meaning(file, column.part) if column.one_for_each_row else "other"


def _kind(file: RFile, column: Column) -> str:
    match _meaning(file, column):
        case "integer":
            return "integer"
        case "number":
            return "number"
        case "integer64":
            return "integer" if _is_exact(objects.large_integers(file, column.part)) else "text"
        case _:
            return "text"


def _is_exact(numbers: Array) -> bool:
    return not ((numbers != MISSING_64) & ((numbers > EXACT) | (numbers < -EXACT))).any()


def _cells(file: RFile, column: Column, first: int, count: int) -> Iterable[Any]:
    """The entries of some rows as values of JSON."""
    part, start, end = column.part, column.start + first, column.start + first + count
    match _meaning(file, column):
        case "text":
            return file.some_texts(part, start, count)
        case "date" | "time":
            return objects.moments(file, part, start, end)
        case "number":
            numbers = file.view(part, start, end)
            absent = np.isnan(numbers) & (numbers.view(">u8") & 0xFFFFFFFF == _NA_BITS)
            return (None if missing else number(one) for one, missing in zip(numbers.tolist(), absent.tolist(), strict=True))
        case "integer64":
            shown: type[int] | type[str] = int if _is_exact(objects.large_integers(file, part)) else str
            return (None if number == MISSING_64 else shown(number) for number in objects.large_integers(file, part, start, end).tolist())
        case "integer":
            return (None if number == table.MISSING_IN_R else number for number in file.view(part, start, end).tolist())
        case "flag":
            return _names(table.flags(file.view(part, start, end)), ["false", "true"])
        case "factor":
            groups = table.factor(file.view(part, start, end), file.texts(objects.slot(part, "levels")))
            return _names(groups, groups.names)
        case "other":
            return repeat(f"<{_type(file, part)}>", count)


def number(value: float) -> float | str:
    # JSON has no form for these numbers.
    return value if math.isfinite(value) else "NaN" if math.isnan(value) else "Infinity" if value > 0 else "-Infinity"


def hours(long: d.timedelta) -> str:
    """A time of a day or a duration, which can be longer than a day."""
    seconds, rest = divmod(abs(long) // d.timedelta(microseconds=1), 1_000_000)
    sign, fraction = "-" if long < d.timedelta() else "", f".{rest:06}" if rest else ""
    return f"{sign}{seconds // 3600:02}:{seconds // 60 % 60:02}:{seconds % 60:02}{fraction}"


def _names(groups: table.Groups, names: list[str]) -> Iterator[str | None]:
    return (None if code < 0 else names[code] for code in groups.codes.tolist())


def _type(file: RFile, part: Part) -> str:
    if part.kind == SYMBOL:
        # An empty slot of an object has this name in the place of NULL.
        return "NULL" if file.name(part) == "\1NULL\1" else "symbol"
    return next(iter(objects.classes(file, part)), _TYPES.get(part.kind, "other"))


def summary(file: RFile) -> bytes:
    """The parts of the file, the outer ones first."""
    entries: list[dict[str, Any]] = []
    waiting, total, letters = deque(file.objects()), 0, 0
    while waiting:
        path, part = waiting.popleft()
        total += 1
        if len(entries) < SUMMARY_ENTRIES:
            size = WIDTHS[part.kind] * part.count if part.kind in WIDTHS else None
            entries.append({"path": path, "type": _type(file, part), "size": size})
        for name, inner in _inner(file, part):
            # The path of a part that is not shown takes no memory.
            shown = total + len(waiting) < SUMMARY_ENTRIES
            letters += len(path) + len(name) if shown else 0
            if letters > ANSWER_BYTES:
                raise ReadError("too-large", "answer_size")
            waiting.append((path + name if shown else "", inner))
    return json.dumps({"viewer": "summary", "format": file.format, "total": total, "entries": entries}).encode()


def _inner(file: RFile, part: Part) -> Iterator[tuple[str, Part]]:
    """The parts of a list or of an object, each with the letters that R uses to reach it."""
    if part.kind == OBJECT:
        yield from ((f"@{name}", inner) for name, inner in (part.attributes or {}).items() if name != "class")
    elif part.kind in (LIST, EXPRESSION, PAIRS):
        names = part.names or (file.texts(part.attributes["names"]) if "names" in (part.attributes or {}) and part.attributes else [])
        for at, inner in enumerate(part.items or []):
            name = names[at] if at < len(names) else None
            yield (f"${name}" if name else f"[[{at + 1}]]"), inner
