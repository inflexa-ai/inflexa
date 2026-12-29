"""The rows of a Parquet file, and of a text file with one row in each line (CSV, TSV). DuckDB scans them.

No text of a request and no name of the file goes into the SQL: a column is `c` with its place, and each value is a parameter.
"""

import csv
import datetime as d
import gzip
import io
import json
import math
import re
from collections.abc import Iterable
from typing import Any, NamedTuple

import duckdb
from fsspec import AbstractFileSystem

from data_reader.aggregate import corner, finite, named, refuse
from data_reader.errors import ReadError
from data_reader.limits import GROUPS, HEAD_BYTES, READ_BYTES, SCAN_MEMORY
from data_reader.remote import Remote
from data_reader.report import Report
from data_reader.request import Axis, Filter, InPlane, InRange, InRegion, InSet, IsBlank, NumberIs, OfColumn, Read, Shape, TextIs
from data_reader.table_cell import EXACT, INFINITE, INTEGER, MISSING, NOT_ZERO, NUMERAL, number_of
from data_reader.tables import place_of

_FILE = "remote://file"
_LOWER = "lower_in_python"
CONFIG: dict[str, Any] = {
    "threads": 1,
    # Each of these threads takes addresses, and with the count of the engine it does not fit into a decoder.
    "async_threads": 0,
    "memory_limit": f"{SCAN_MEMORY >> 20}MiB",
    "temp_directory": "",
    "autoinstall_known_extensions": False,
    "autoload_known_extensions": False,
}

_SMALL_INTEGERS = ("TINYINT", "SMALLINT", "INTEGER", "UTINYINT", "USMALLINT", "UINTEGER")
_LARGE_INTEGERS = ("BIGINT", "UBIGINT")
_FRACTIONS = ("FLOAT", "DOUBLE", "DECIMAL")
_MOMENTS = ("DATE", "TIMESTAMP")
_NUMBER_TESTS = {
    "equals": "{0} = {1}",
    "notEqual": "{0} <> {1}",
    "lessThan": "{0} < {1}",
    "lessThanOrEqual": "{0} <= {1}",
    "greaterThan": "{0} > {1}",
    "greaterThanOrEqual": "{0} >= {1}",
    "absGreaterThan": "abs({0}) > {1}",
    "absLessThan": "abs({0}) < {1}",
}
_TEXT_TESTS = {
    "contains": "contains({0}, {1})",
    "notContains": "NOT contains({0}, {1})",
    "equals": "{0} = {1}",
    "notEqual": "{0} <> {1}",
    "startsWith": "starts_with({0}, {1})",
    "endsWith": "ends_with({0}, {1})",
}

_LINE_END = re.compile(r"\r\n|\r|\n")


def _lower(entry: str) -> str:
    """The small letters as a page has them. The engine knows no final sigma, and it makes one letter of `İ`."""
    return f"CASE WHEN regexp_matches({entry}, '[Σİ]') THEN {_LOWER}({entry}) ELSE lower({entry}) END"


def _texts(words: Iterable[str]) -> str:
    return ", ".join(f"'{word}'" for word in words)


class Column(NamedTuple):
    name: str
    # SQL for the entry as a text and as a number. A missing entry is NULL in both.
    text: str
    number: str
    # SQL over all rows: whether the column has numbers. A type can tell it with no scan.
    is_number: str


def _whole(number: str) -> str:
    return f"coalesce(bool_and(abs({number}) <= {EXACT} AND trunc({number}) = {number}), true)"


def _of_text(name: str, entry: str) -> Column:
    """A column of a text file is one of numbers when each of its entries is a number or missing."""
    text = f"CASE WHEN {entry} NOT IN ({_texts(MISSING)}) THEN {entry} END"
    exact = f"TRY_CAST(trim({entry}, ' ') AS HUGEINT)"
    value = f"TRY_CAST(trim({entry}, ' ') AS DOUBLE)"
    smallest = f"CASE WHEN starts_with(ltrim({entry}, ' '), '-') THEN -{math.ulp(0)!r}::DOUBLE ELSE {math.ulp(0)!r}::DOUBLE END"
    endless = " ".join(f"WHEN '{word}' THEN '{number}'::DOUBLE" for word, number in INFINITE.items())
    number = (
        f"CASE WHEN regexp_full_match({entry}, '{NUMERAL}') THEN "
        f"CASE WHEN length({entry}) > 15 AND regexp_full_match({entry}, '{INTEGER}') "
        f"AND coalesce({exact} NOT BETWEEN -{EXACT} AND {EXACT}, true) THEN NULL "
        f"WHEN {value} = 0 AND regexp_matches({entry}, '{NOT_ZERO}') THEN {smallest} "
        f"ELSE {value} END "
        f"ELSE CASE trim({entry}, ' ') {endless} END END"
    )
    return Column(name, text, number, f"coalesce(bool_and(({text}) IS NULL OR ({number}) IS NOT NULL), true)")


def _of_type(name: str, entry: str, kind: str) -> Column:
    """A column of a file with types. A text stays a text there, also when it looks like a number."""
    text, number, is_number = f"CAST({entry} AS VARCHAR)", "NULL::DOUBLE", "false"
    if kind.endswith("]") or kind.startswith(("STRUCT", "MAP", "BLOB")):
        text = "NULL::VARCHAR"
    elif kind in _SMALL_INTEGERS:
        number, is_number = f"CAST({entry} AS DOUBLE)", "true"
    elif kind in _LARGE_INTEGERS:
        # A page shows such a column as text when a double cannot hold each of its integers.
        number = f"CAST({entry} AS DOUBLE)"
        is_number = f"coalesce(max({entry}) <= {EXACT} AND min({entry}) >= -{EXACT}, true)"
    elif kind.startswith(_FRACTIONS):
        value = f"CAST({entry} AS DOUBLE)"
        number, is_number = f"CASE WHEN NOT isnan({value}) THEN {value} END", "true"
    elif kind.startswith(_MOMENTS):
        moment = entry if kind.endswith("ZONE") else f"CAST({entry} AS TIMESTAMP)"
        text = f"TRY(strftime(make_timestamp_ms(epoch_ms({moment})), '%Y-%m-%dT%H:%M:%S.%gZ'))"
    elif kind == "VARCHAR" or kind.startswith("ENUM"):
        text = f"CASE WHEN {text} NOT IN ({_texts(MISSING)}) THEN {text} END"
    return Column(name, text, number, is_number)


class _Bytes(io.RawIOBase):
    """One open handle of the engine. It can have more than one, each with its own place."""

    def __init__(self, remote: Remote) -> None:
        self._remote, self._place = remote, 0

    def readable(self) -> bool:
        return True

    def seekable(self) -> bool:
        return True

    def readinto(self, buffer: Any) -> int:
        self._remote.seek(self._place)
        done = self._remote.readinto(buffer)
        self._place += done
        return done

    def seek(self, offset: int, whence: int = io.SEEK_SET) -> int:
        self._place = {io.SEEK_SET: 0, io.SEEK_CUR: self._place, io.SEEK_END: self._remote.size}[whence] + offset
        return self._place

    def tell(self) -> int:
        return self._place


class _OneFile(AbstractFileSystem):  # type: ignore[misc]
    protocol = "remote"
    cachable = False

    def __init__(self, remote: Remote) -> None:
        super().__init__()
        self._remote = remote

    def _open(self, path: str, mode: str = "rb", **_: Any) -> _Bytes:
        return _Bytes(self._remote)

    def info(self, path: str, **_: Any) -> dict[str, Any]:
        return {"name": path, "size": self._remote.size, "type": "file"}

    def modified(self, path: str) -> d.datetime:
        return d.datetime(2000, 1, 1, tzinfo=d.UTC)

    def glob(self, path: str, **_: Any) -> list[str]:
        return [path]


class Scan:
    """`delimiter` is for a text file, and None for a Parquet file."""

    def __init__(self, remote: Remote, delimiter: str | None, report: Report) -> None:
        self._engine = duckdb.connect(config=CONFIG)
        self._engine.register_filesystem(_OneFile(remote))
        self._engine.create_function(_LOWER, str.lower, ["VARCHAR"], "VARCHAR")
        # The lock of the decoder refuses the same things. A platform can refuse the lock, and the engine then still opens this file only.
        for setting in (f"allowed_paths = ['{_FILE}']", "enable_external_access = false", "lock_configuration = true"):
            self._engine.execute(f"SET {setting}")
        self._values: list[Any] = []
        # The types of the columns, and none for a text file.
        self._types: list[str] = []
        report.format = "parquet" if delimiter is None else "csv"
        if delimiter is None:
            self._types = [kind for _, kind, *_ in self._ask(f"DESCRIBE FROM read_parquet('{_FILE}')")]
            places = ", ".join(f"c{at}" for at in range(len(self._types)))
            self._source = f"read_parquet('{_FILE}') AS t({places})"
            columns = [_of_type(name, f"c{at}", kind) for at, (name, kind) in enumerate(zip(self._names(), self._types, strict=True))]
        else:
            if remote.size >= READ_BYTES:
                raise ReadError("too-large", "source_bytes", needed=remote.size)
            # A question scans the text two times, thus its bytes stay here.
            remote.plan([(0, remote.size)])
            first = remote.read(2)
            remote.seek(0)
            is_packed = first == b"\x1f\x8b"
            above, (header, *self._first) = _first_records(remote, is_packed, delimiter)
            typed = ", ".join(f"'c{at}': 'VARCHAR'" for at in range(len(header)))
            self._source = (
                f"read_csv('{_FILE}', auto_detect = false, header = true, skip = {above}, delim = '{delimiter}', "
                f"quote = '\"', escape = '\"', compression = '{'gzip' if is_packed else 'none'}', columns = {{{typed}}})"
            )
            if len(header) == 1:
                # An empty line is no row, and in a file with one column it looks like a missing entry.
                self._source = f"(SELECT c0 FROM {self._source} WHERE c0 IS NOT NULL)"
            columns = [_of_text(name, f"c{at}") for at, name in enumerate(header)]
        self._columns = columns

    def answer(self, read: Read) -> bytes:
        match read.kind:
            case "facts":
                return json.dumps(self._facts()).encode()
            case "aggregate" if read.table == "":
                if read.part:
                    refuse()
                return json.dumps(self._aggregate(read)).encode()
            case _:
                raise ReadError("not_found", "name")

    def _ask(self, sql: str) -> list[tuple[Any, ...]]:
        try:
            return self._engine.execute(sql, self._values).fetchall()
        except duckdb.OutOfMemoryException:
            raise ReadError("too-large", "address_space") from None

    def _bound(self, value: Any) -> str:
        self._values.append(value)
        return f"${len(self._values)}"

    def _names(self) -> list[str]:
        """The names of a Parquet file as they are. The engine gives another name to a column when two differ only by their case."""
        parts = iter(self._ask(f"SELECT name, num_children FROM parquet_schema('{_FILE}')"))

        def skip(count: int) -> None:
            for _ in range(count):
                skip(next(parts)[1] or 0)

        names = []
        for _ in range(next(parts)[1] or 0):
            name, inner = next(parts)
            names.append(name)
            skip(inner or 0)
        return names

    def _facts(self) -> dict[str, Any]:
        # The count comes first, because it refuses a text file whose records are not equal.
        [(rows,)] = self._ask(f"SELECT count(*) FROM {self._source}")
        # The facts read no whole column, because a file can have thousands of them. Only a question looks at each entry of its columns.
        if self._types:
            kinds = [
                "integer" if kind in _SMALL_INTEGERS + _LARGE_INTEGERS else "number" if one.is_number == "true" else "text"
                for one, kind in zip(self._columns, self._types, strict=True)
            ]
        else:
            kinds = [_kind(record[at] for record in self._first) for at in range(len(self._columns))]
        described = [{"name": one.name, "kind": kind} for one, kind in zip(self._columns, kinds, strict=True)]
        return {"viewer": "table", "tables": [{"name": "", "rows": rows, "columns": described}]}

    def _aggregate(self, read: Read) -> dict[str, Any]:
        groups = [one.rule.group[0] for one in read.filters if isinstance(one.rule, OfColumn) and one.rule.group]
        asked = [*([] if read.by is None else [read.by]), *read.measures, *groups, *(name for one in read.filters for name in named(one))]
        names = [column.name for column in self._columns]
        used = {name: self._columns[place_of(names, name)] for name in asked}
        columns = [*used.values()]
        is_group = "true" if read.by is None else _whole(f"({used[read.by].number})")
        [(rows, is_whole, *numbers)] = self._ask(
            f"SELECT {', '.join(['count(*)', is_group, *(one.is_number for one in columns)])} FROM {self._source}"
        )
        self._numbers = {name for name, is_number in zip(used, numbers, strict=True) if is_number}
        self._places = {name: f"v{at}" for at, name in enumerate(used)}
        if not self._numbers.issuperset(read.measures) or (read.by in self._numbers and not is_whole):
            refuse()

        kept = " AND ".join(self._passing(one) for one in read.filters) or "true"
        entries = ", ".join(f"{one.number if one.name in self._numbers else one.text} AS {self._places[one.name]}" for one in columns)
        measured = [
            f"count({v}), sum({v}), count(*) FILTER ({v} > 0), min({v}), median({v}), max({v})"
            for v in (self._places[name] for name in read.measures)
        ]
        group = "NULL" if read.by is None else self._places[read.by]
        if read.by in self._numbers:
            group = f"CAST(CAST({group} AS BIGINT) AS VARCHAR)"
        most = GROUPS // max(1, len(read.measures))
        found = self._ask(
            f"SELECT {', '.join([group, 'count(*)', *measured])} FROM (SELECT {entries or '1'} FROM {self._source}) WHERE {kept} "
            f"GROUP BY {group} ORDER BY 1 NULLS FIRST LIMIT {most + 1}"
        )
        if len(found) > most:
            raise ReadError("too-large", "answer_size")
        return {
            "rows": rows,
            "matching": sum(count for _, count, *_ in found),
            "parts": 1,
            "groups": [
                {"name": name, "count": count, "measures": [_measure(*numbers[at : at + 6]) for at in range(0, len(numbers), 6)]}
                for name, count, *numbers in found
            ],
        }

    def _passing(self, one: Filter) -> str:
        """SQL that is true or false for each row. A missing entry passes only the condition that asks for it."""
        match one.rule:
            case InRegion():
                raise ReadError("not_found", "name")
            case InPlane(x, y, shape):
                passes = self._inside(x, y, shape)
            case OfColumn(name, condition, group):
                passes = self._holds(name, condition)
                if group:
                    passes += f" AND {self._holds(group[0], IsBlank() if group[1] is None else InSet((group[1],)))}"
        return f"{'NOT ' if one.exclude else ''}coalesce({passes}, false)"

    def _holds(self, name: str, condition: InSet | InRange | NumberIs | TextIs | IsBlank) -> str:
        place, is_number = self._places[name], name in self._numbers
        match condition:
            case IsBlank():
                return f"{place} IS NULL"
            case InSet(values):
                wanted = [number for value in values if (number := number_of(value)) is not None] if is_number else [*values]
                return f"list_contains({self._bound(wanted)}::{'DOUBLE' if is_number else 'VARCHAR'}[], {place})"
            case InRange(low, high) if is_number:
                return f"{place} BETWEEN {self._bound(low)} AND {self._bound(high)}"
            case NumberIs(number_test, number) if is_number:
                return _NUMBER_TESTS[number_test].format(place, self._bound(number))
            case TextIs(text_test, text) if not is_number:
                return _TEXT_TESTS[text_test].format(_lower(place), self._bound(text.lower()))
            case _:
                refuse()

    def _inside(self, x: Axis, y: Axis, shape: Shape) -> str:
        """The rows inside of a shape, as `aggregate` has it."""
        if not self._numbers.issuperset((x.column, y.column)):
            refuse()
        across, up = self._drawn(x), self._drawn(y)
        corners = [(corner(x, left), corner(y, low)) for left, low in shape.corners]
        if shape.is_box:
            return " AND ".join(
                f"{axis} BETWEEN {self._bound(low)} AND {self._bound(high)}" for axis, low, high in zip((across, up), *corners, strict=True)
            )
        crossed = []
        for (x1, y1), (x2, y2) in zip([corners[-1], *corners], corners, strict=False):
            if y1 != y2:
                start, end, left, slope, low = (f"{self._bound(value)}::DOUBLE" for value in (y1, y2, x1, x2 - x1, y1))
                edge = f"{slope} * (({up} - {low}) / ({end} - {start})) + {left}"
                crossed.append(f"((({start} > {up}) <> ({end} > {up})) AND {across} < {edge})::INTEGER")
        return f"({' + '.join(crossed) or '0'}) % 2 = 1"

    def _drawn(self, axis: Axis) -> str:
        place = self._places[axis.column]
        if not axis.log:
            return place
        zero = "" if axis.zero is None else f"WHEN {place} = 0 THEN {self._bound(axis.zero)}::DOUBLE "
        return f"log10(CASE {zero}WHEN {place} > 0 THEN {place} END)"


def _kind(entries: Iterable[str]) -> str:
    kind = "integer"
    for text in entries:
        if text in MISSING:
            continue
        number = number_of(text)
        if number is None:
            return "text"
        if not number.is_integer() or abs(number) > EXACT:
            kind = "number"
    return kind


def _measure(count: int, total: float | None, above: int, low: float | None, median: float | None, high: float | None) -> dict[str, Any]:
    if total is None or low is None or median is None or high is None:
        return {"count": 0, "sum": 0.0, "above": 0, "spread": None}
    return {
        "count": count,
        "sum": finite(total),
        "above": above,
        "spread": {"min": finite(low), "median": finite(median), "max": finite(high)},
    }


def _first_records(remote: Remote, is_packed: bool, delimiter: str) -> tuple[int, list[list[str]]]:
    """The count of the lines above the table of a text file, and the records at its start. The first one has the names of the columns."""
    with gzip.open(_Bytes(remote)) if is_packed else _Bytes(remote) as file:
        head = file.read(HEAD_BYTES) or b""
    is_cut = len(head) == HEAD_BYTES
    text = head.decode("utf-8-sig", "replace")
    csv.field_size_limit(HEAD_BYTES)
    start, body = _table_start(text, delimiter)
    records: list[list[str]] = []
    try:
        for record in csv.reader(io.StringIO(text[start:], newline=""), delimiter=delimiter, strict=True):
            if record:
                records.append(record)
    except csv.Error:
        # The cut can be inside of a quoted entry.
        if not is_cut:
            raise
    else:
        if is_cut:
            records.pop()
    # The names can be after a cut that is inside of the lines above them.
    if not records or (is_cut and body == len(text)):
        raise ReadError("unsupported", "layout")
    above = _LINE_END.split(text[:start])[:-1]
    names = _record(text, start, delimiter)
    ends = {*_LINE_END.findall(text, 0, start), *(_LINE_END.findall(text, names[1], names[1] + 2)[:1] if names else [])}
    # The engine takes a quote at the start of an entry, or the other end of a line, as a part of the table. Then it leaves out rows with
    # no error. A line with another quote can be a row of the table, when it has as many entries.
    if above and (
        names is None
        or len(ends) > 1
        or any(re.search(rf'{delimiter}\s*"', line) for line in above)
        or any(_record(line, 0, delimiter) is None and line.count(delimiter) + 1 == names[0] for line in above)
    ):
        raise ReadError("unsupported", "layout")
    return len(above), records


def _table_start(text: str, delimiter: str) -> tuple[int, int]:
    """The places of the names of the columns and of the first line with no hash. The rule is `tableStart` of the harness: the lines with
    a hash right above that line belong to the table when they have as many entries, and each other one is a comment."""

    def width(text: str, at: int = 0) -> int | None:
        found = _record(text, at, delimiter)
        return found and found[0]

    at, run = 0, None
    while at < len(text):
        end = _LINE_END.search(text, at)
        line, after = (text[at : end.start()], end.end()) if end else (text[at:], len(text))
        if line.startswith("#"):
            mine = width(line)
            if run is None or run[1] != mine:
                run = at, mine
        elif line:
            break
        at = after
    is_table = run and (at == len(text) or width(text, at) in (None, run[1]))
    return (run[0] if run and is_table else at), at


def _record(text: str, at: int, delimiter: str) -> tuple[int, int] | None:
    """The count of the entries of the record at a place, and the place of its end, or None for a broken quote. The grammar is the one of
    `delimitedRecords` in the harness."""
    entry = re.compile(rf'(?:"(?:[^"]|"")*+"|[^"\r\n{delimiter}]*+)({delimiter}|(?=[\r\n])|\Z)')
    count = 0
    while found := entry.match(text, at):
        count, at = count + 1, found.end()
        if found[1] != delimiter:
            return count, at
    return None


def is_parquet(first: bytes) -> bool:
    return first.startswith(b"PAR1")
