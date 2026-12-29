"""The sheets of an Excel or an OpenDocument workbook as tables. The library reads the stored values, and runs no formula."""

import datetime as d
import json
from collections.abc import Iterable, Iterator
from itertools import islice
from typing import IO, Any, NamedTuple, cast
from zipfile import ZipFile

from python_calamine import CalamineSheet, CalamineWorkbook, SheetTypeEnum

from data_reader import tables
from data_reader.errors import ReadError
from data_reader.limits import WORKBOOK_BYTES, WORKBOOK_PART_BYTES
from data_reader.remote import Remote
from data_reader.report import Report
from data_reader.request import Read
from data_reader.table_cell import EXACT

_ZIP = b"PK\3\4"
# The container of an XLS file, and also of a workbook with a password.
_COMPOUND = b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1"

_ODS = (b"application/vnd.oasis.opendocument.spreadsheet", b"application/vnd.oasis.opendocument.spreadsheet-template")

Cell = int | float | str | d.time | d.date | d.timedelta


def is_workbook(first: bytes) -> bool:
    return first.startswith((_ZIP, _COMPOUND))


class Sheet(NamedTuple):
    cells: CalamineSheet
    names: list[str]
    # The place of the first row of data, from the first row of the sheet.
    start: int
    total: int

    def rows(self, first: int = 0, count: int | None = None) -> Iterator[list[Cell]]:
        start = self.start + first
        return islice(self.cells.iter_rows(), start, None if count is None else start + count)


class Workbook:
    def __init__(self, remote: Remote, first: bytes, report: Report) -> None:
        if remote.size > WORKBOOK_BYTES:
            raise ReadError("too-large", "source_bytes", needed=remote.size)
        # Any ZIP file can come here. Its list is at its end, thus another one is refused before its bytes come.
        report.format = _format_of_zip(remote) if first.startswith(_ZIP) else "xls"
        remote.seek(0)
        # The library needs only `read` and `seek`.
        self._book = CalamineWorkbook.from_filelike(cast(IO[bytes], remote))
        # The library finds a sheet by its name, also a chart.
        if len(set(self._book.sheet_names)) < len(self._book.sheet_names):
            raise ReadError("unsupported", "layout")
        # From a chart, the library reads rows that are not there, or it fails.
        self._sheets = [(at, sheet.name) for at, sheet in enumerate(self._book.sheets_metadata) if sheet.typ == SheetTypeEnum.WorkSheet]

    def answer(self, read: Read) -> bytes:
        match read.kind:
            case "facts":
                return self._facts()
            case "rows":
                return self._rows(read)
            case "aggregate":
                return self._aggregate(read)
            case _:
                raise ReadError("not_found", "name")

    def _facts(self) -> bytes:
        described = []
        for at, name in self._sheets:
            if sheet := self._sheet(at):
                kinds = _kinds(sheet, range(len(sheet.names)))
                columns = [{"name": title, "kind": kind} for title, kind in zip(sheet.names, kinds, strict=True)]
                described.append({"name": name, "rows": sheet.total, "columns": columns})
        return json.dumps({"viewer": "table", "tables": described}).encode()

    def _rows(self, read: Read) -> bytes:
        sheet = self._named(read.name)
        if sheet is None or max(read.columns) >= len(sheet.names):
            raise ReadError("not_found", "name")
        kinds = _kinds(sheet, read.columns)
        shown = (
            [_shown(row[at], kind) for at, kind in zip(read.columns, kinds, strict=True)] for row in sheet.rows(read.first, read.count)
        )
        return tables.encoded(read, sheet.total, shown)

    def _aggregate(self, read: Read) -> bytes:
        sheet = self._named(read.table)
        if sheet is None:
            raise ReadError("not_found", "name")

        def load(at: int) -> tuple[str, Iterable[Any]]:
            [kind] = _kinds(sheet, [at])
            return kind, (_shown(row[at], kind) for row in sheet.rows())

        return tables.Loaded(sheet.total, sheet.names, load).answer(read)

    def _named(self, name: str | None) -> Sheet | None:
        return next((self._sheet(at) for at, other in self._sheets if other == name), None)

    def _sheet(self, at: int) -> Sheet | None:
        """The names of the columns, or None for a sheet with no cell."""
        cells = self._book.get_sheet_by_index(at)
        if cells.start is None:
            return None
        top, left = cells.start
        # The rows start at the first one of the sheet, and at the first column that has a cell.
        first = next(islice(cells.iter_rows(), top, None))
        # A title above a table, or the names of groups of columns, fill only some cells.
        named = all(isinstance(cell, str) for cell in first) and 2 * sum(map(bool, first)) > len(first)
        names = [cell if named and isinstance(cell, str) and cell else _letters(left + column) for column, cell in enumerate(first)]
        return Sheet(cells, names, top + named, cells.height - named)


def _format_of_zip(remote: Remote) -> str:
    with ZipFile(cast(IO[bytes], remote)) as file:
        names, about = set(file.namelist()), next((part for part in file.infolist() if part.filename == "mimetype"), None)
        # Two parts can have one name, and the library can take another one than this list shows.
        largest = max((part.file_size for part in file.infolist()), default=0)
        # A list can say that a large part is small. A read of it then fetches its packed size.
        is_ods = about is not None and max(about.file_size, about.compress_size) < 100 and file.read(about) in _ODS
    form = "xlsb" if "xl/workbook.bin" in names else "xlsx" if "xl/workbook.xml" in names else "ods" if is_ods else None
    if form is None:
        raise ReadError("unsupported", "layout")
    if largest > WORKBOOK_PART_BYTES:
        raise ReadError("too-large", "address_space", needed=largest)
    return form


def _letters(column: int) -> str:
    """The name that Excel shows for a column, from 0: A to Z, then AA."""
    letters = ""
    while column >= 0:
        column, letter = divmod(column, 26)
        letters, column = chr(ord("A") + letter) + letters, column - 1
    return letters


def _kinds(sheet: Sheet, columns: Iterable[int]) -> list[str]:
    """The kinds of some columns. All cells of a column decide, thus a window of rows has the kind that the facts have."""
    places = list(columns)
    kinds = [""] * len(places)
    for row in sheet.rows():
        for at, place in enumerate(places):
            if (cell := row[place]) == "" or kinds[at] == "text":
                continue
            # A logical value is an integer for Python.
            if not isinstance(cell, int | float) or isinstance(cell, bool):
                kinds[at] = "text"
            elif not float(cell).is_integer() or abs(cell) > EXACT:
                kinds[at] = "number"
            elif not kinds[at]:
                kinds[at] = "integer"
    return [kind or "text" for kind in kinds]


def _shown(cell: Cell, kind: str) -> int | float | str | None:
    """A cell as a value of JSON. The library gives an empty text for an empty cell, for an error, and for a formula with no result."""
    match cell:
        case "":
            return None
        case bool():
            return "true" if cell else "false"
        case int() | float():
            number = int(cell) if abs(cell) <= EXACT and float(cell).is_integer() else tables.number(cell)
            return str(number) if kind == "text" else number
        case d.timedelta():
            return _hours(cell)
        case d.date() | d.time():
            return cell.isoformat()
        case _:
            return cell


def _hours(long: d.timedelta) -> str:
    seconds, rest = divmod(abs(long) // d.timedelta(microseconds=1), 1_000_000)
    sign, fraction = "-" if long < d.timedelta() else "", f".{rest:06}" if rest else ""
    return f"{sign}{seconds // 3600:02}:{seconds // 60 % 60:02}:{seconds % 60:02}{fraction}"
