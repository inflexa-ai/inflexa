"""The data files of SAS, SPSS, and Stata as one table. ReadStat decodes them, through `pyreadstat`."""

import datetime as d
import json
import re
from collections.abc import Callable
from typing import Any

import pyreadstat

from data_reader import tables
from data_reader.errors import ReadError
from data_reader.limits import MIB
from data_reader.remote import Remote
from data_reader.report import Report
from data_reader.request import Read

_READERS: dict[str, Callable[..., Any]] = {
    "sas7bdat": pyreadstat.read_sas7bdat,
    "xpt": pyreadstat.read_xport,
    "sav": pyreadstat.read_sav,
    "dta": pyreadstat.read_dta,
}
_SAS_FIRST = bytes(12) + b"\xc2\xea\x81\x60"
_XPT_FIRST = b"HEADER RECORD***"
_SPSS_FIRST = (b"$FL2", b"$FL3")
_STATA_FIRST = b"<stata_dta>"
# The versions of Stata before 13: the version, the order of the bytes, and the kind of the file.
_OLD_STATA = re.compile(rb"[\x68-\x73][\x01\x02]\x01\x00", re.DOTALL)
# An XPT file has one such record of 80 bytes for each of its tables.
_XPT_MEMBER = re.compile(rb"HEADER RECORD\*{7}MEMB(?:ER|V8)  HEADER RECORD")
_RECORD_BYTES, _PIECE_RECORDS = 80, 50_000

_SAS_START, _SPSS_START = d.datetime(1960, 1, 1), d.datetime(1582, 10, 14)
_DAY, _SECOND, _MILLISECOND = d.timedelta(days=1), d.timedelta(seconds=1), d.timedelta(milliseconds=1)
_WIDTH = re.compile(r"[\d.]+$")
_SEPARATED = ("DDMMYY", "MMDDYY", "YYMMDD")
_SAS_DATES = {
    *("DATE", "WEEKDATE", "WEEKDATX", "WORDDATE", "WORDDATX", "JULIAN", "E8601DA", "B8601DA", "IS8601DA"),
    *(name + separator for name in _SEPARATED for separator in ("", *"BCDNPS")),
}
_SAS_MOMENTS = {"DATETIME", "DATEAMPM", "MDYAMPM", "DTDATE", "E8601DT", "B8601DT", "IS8601DT", "B8601DN", "E8601DN"}
_SAS_TIMES = {"TIME", "TIMEAMPM", "TOD", "HHMM", "E8601TM", "B8601TM", "IS8601TM"}
_SPSS_DATES, _SPSS_MOMENTS, _SPSS_TIMES = {"DATE", "ADATE", "EDATE", "JDATE", "SDATE"}, {"DATETIME", "YMDHMS"}, {"TIME", "DTIME"}
_STATA_DATE, _STATA_MOMENT = re.compile(r"%-?(?:td|d)"), re.compile(r"%-?tc")
_STATA_TIME = re.compile(r"%-?tc(?:HH|Hh|hH|hh|MM|SS|ss|[:. _]|\.s+)+")
# The part of a column that is in memory at a time for the count of its rows. Python takes about this much more for each entry.
_COUNTED_BYTES, _ENTRY_BYTES = 64 * MIB, 64
_INTEGERS = ("int8", "int16", "int32")


def format_of(first: bytes) -> str | None:
    if first.startswith(_SAS_FIRST):
        return "sas7bdat"
    if first.startswith(_XPT_FIRST):
        return "xpt"
    if first.startswith(_SPSS_FIRST):
        return "sav"
    return "dta" if first.startswith(_STATA_FIRST) or _OLD_STATA.match(first) else None


class Datafile:
    def __init__(self, remote: Remote, form: str, report: Report) -> None:
        self._remote, self._form = remote, form
        report.format = form
        # The library shows only the first table.
        if form == "xpt" and _members(remote) != 1:
            raise ReadError("unsupported", "layout")
        _, self._about = self._load(metadataonly=True)
        self._names: list[str] = self._about.column_names
        # The library finds a column by its name.
        if len(set(self._names)) < len(self._names):
            raise ReadError("unsupported", "layout")

    def answer(self, read: Read) -> bytes:
        match read.kind:
            case "facts":
                self._check_end()
                columns = [self._described(name) for name in self._names]
                return json.dumps({"viewer": "table", "tables": [{"name": "", "rows": self._rows(), "columns": columns}]}).encode()
            case "rows" if read.name == "" and max(read.columns) < len(self._names):
                return self._some_rows(read)
            case _:
                raise ReadError("not_found", "name")

    def _load(self, **asked: Any) -> tuple[dict[str, list[Any]], Any]:
        self._remote.seek(0)
        found: tuple[dict[str, list[Any]], Any] = _READERS[self._form](
            self._remote, output_format="dict", disable_datetime_conversion=True, **asked
        )
        return found

    def _check_end(self) -> None:
        """Refuse a file that lost its end. The facts give the count that the file declares, thus its last row must be there."""
        count = self._about.number_rows or 0
        # The library looks for each page of a SAS7BDAT file when it opens it. Its last row needs the whole file, which can be large.
        if self._form == "sas7bdat" or not self._names or count <= 0:
            return
        [last] = self._load(usecols=self._names[:1], row_offset=count - 1, row_limit=1)[0].values()
        if len(last) != 1:
            raise ReadError("unsupported", "layout")

    def _rows(self) -> int:
        """The count of the rows. An XPT file does not have it, and a program that wrote a file as a stream can leave it out."""
        if (count := self._about.number_rows) is not None and count >= 0:
            return int(count)
        if not self._names:
            return 0
        numbers = (name for name in self._names if self._type(name) != "string")
        name, count = next(numbers, self._names[0]), 0
        rows = max(1, _COUNTED_BYTES // (_ENTRY_BYTES + self._about.variable_storage_width[name]))
        while True:
            found = len(self._load(usecols=[name], row_offset=count, row_limit=rows)[0][name])
            count += found
            if found < rows:
                return count

    def _some_rows(self, read: Read) -> bytes:
        total = self._rows()
        names = [self._names[at] for at in read.columns]
        shown: list[Any] = [[] for _ in names]
        # The library takes a count of 0 for all rows.
        if (count := min(read.count, total - read.first)) > 0:
            found, _ = self._load(usecols=names, row_offset=read.first, row_limit=count)
            # A file can end before the rows that it declares.
            if any(len(found[name]) != count for name in names):
                raise ReadError("unsupported", "layout")
            shown = [map(self._shown(name), found[name]) for name in names]
        return tables.encoded(read, total, zip(*shown, strict=True))

    def _type(self, name: str) -> str:
        return str(self._about.readstat_variable_types[name])

    def _described(self, name: str) -> dict[str, Any]:
        is_text = self._type(name) == "string"
        kind = "text" if is_text or self._moment(name) else "integer" if self._type(name) in _INTEGERS else "number"
        told: dict[str, Any] = {"name": name, "kind": kind}
        if label := self._about.column_names_to_labels.get(name):
            told["label"] = label
        # Stata can also name the letter of a missing value, which no row shows.
        texts = self._about.variable_value_labels.get(name, {})
        labels = {value: text for value, text in texts.items() if isinstance(value, str) == is_text}
        if labels:
            told["labels"] = [{"value": value if is_text else _plain(value), "label": text} for value, text in labels.items()]
        return told

    def _shown(self, name: str) -> Callable[[Any], Any]:
        """How an entry of this column shows as a value of JSON. The library gives `None` for a missing number."""
        if self._type(name) == "string":
            return lambda value: value or None
        moment = self._moment(name)
        return lambda value: None if value is None or value != value else moment(value) if moment else _plain(value)

    def _moment(self, name: str) -> Callable[[float], str] | None:
        """How a number of this column shows as a date or as a time, by the format of the column."""
        form = self._about.original_variable_types.get(name) or ""
        if self._type(name) == "string":
            return None
        if self._form == "dta":
            if _STATA_DATE.match(form):
                return _date(_SAS_START, _DAY)
            if _STATA_TIME.fullmatch(form):
                # The number is a moment, and the format shows only its clock.
                return _time(_MILLISECOND, _DAY)
            return _date_and_time(_SAS_START, _MILLISECOND) if _STATA_MOMENT.match(form) else None
        word = _WIDTH.sub("", form.upper())
        if self._form == "sav":
            if word in _SPSS_DATES:
                return _date(_SPSS_START, _SECOND)
            return _date_and_time(_SPSS_START, _SECOND) if word in _SPSS_MOMENTS else _time(_SECOND) if word in _SPSS_TIMES else None
        if word in _SAS_DATES:
            return _date(_SAS_START, _DAY)
        return _date_and_time(_SAS_START, _SECOND) if word in _SAS_MOMENTS else _time(_SECOND) if word in _SAS_TIMES else None


def _plain(value: float) -> int | float | str:
    return value if isinstance(value, int) else tables.number(value)


def _date(start: d.datetime, unit: d.timedelta) -> Callable[[float], str]:
    return lambda value: _or_number(value, lambda: (start + value * unit).date().isoformat())


def _date_and_time(start: d.datetime, unit: d.timedelta) -> Callable[[float], str]:
    return lambda value: _or_number(value, lambda: (start + value * unit).isoformat())


def _time(unit: d.timedelta, most: d.timedelta | None = None) -> Callable[[float], str]:
    return lambda value: _or_number(value, lambda: tables.hours(value * unit % most if most else value * unit))


def _or_number(value: float, shown: Callable[[], str]) -> str:
    try:
        return shown()
    except (OverflowError, ValueError):
        # Python has no date outside of the years 1 to 9999.
        return str(value)


def _members(remote: Remote) -> int:
    remote.seek(0)
    count = 0
    while piece := remote.read(_RECORD_BYTES * _PIECE_RECORDS):
        count += sum(found.start() % _RECORD_BYTES == 0 for found in _XPT_MEMBER.finditer(piece))
    return count
