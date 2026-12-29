"""The data files of SAS, SPSS, and Stata in the viewer of tables."""

import datetime as d
from collections.abc import Callable, Iterator
from pathlib import Path
from typing import Any

import numpy as np
import pandas as pd
import pyreadstat
import pytest

from tests.client import Answer, Reader
from tests.host import Host

UNSUPPORTED = (422, "unsupported")
ROWS = 3
FRAME = pd.DataFrame(
    {
        "name": ["Ada", "é 名", ""],
        "size": [1.5, -2.25, None],
        "day": [d.date(1960, 1, 1), d.date(2026, 1, 31), d.date(1582, 10, 15)],
        "moment": [d.datetime(1960, 1, 1, 0, 0, 1), d.datetime(2026, 1, 31, 12, 0, 5), d.datetime(1999, 12, 31, 23, 59, 59)],
        "sex": [1.0, 2.0, 1.0],
    }
)
LABELS: dict[str, str | None] = {"sex": "Sex of the person"}
VALUES = {"sex": {1: "Male", 2: "Female"}}
SHOWN = [
    ["Ada", "é 名", None],
    [1.5, -2.25, None],
    ["1960-01-01", "2026-01-31", "1582-10-15"],
    ["1960-01-01T00:00:01", "2026-01-31T12:00:05", "1999-12-31T23:59:59"],
    [1, 2, 1],
]


def _sas(path: Path, frame: pd.DataFrame, formats: dict[str, str] | None = None) -> None:
    pyreadstat.write_sas7bdat(frame, path, column_labels=LABELS if "sex" in frame else None, variable_format=formats)


def _xpt(path: Path, frame: pd.DataFrame, formats: dict[str, str] | None = None) -> None:
    pyreadstat.write_xport(frame, path, column_labels=LABELS if "sex" in frame else None, variable_format=formats)


def _sav(path: Path, frame: pd.DataFrame, formats: dict[str, str] | None = None, **more: Any) -> None:
    about: dict[str, Any] = {"column_labels": LABELS, "variable_value_labels": VALUES} if "sex" in frame else {}
    pyreadstat.write_sav(frame, path, variable_format=formats, **about, **more)


def _zsav(path: Path, frame: pd.DataFrame, formats: dict[str, str] | None = None) -> None:
    _sav(path, frame, formats, compress=True)


def _dta(path: Path, frame: pd.DataFrame, formats: dict[str, str] | None = None, **more: Any) -> None:
    about: dict[str, Any] = {"column_labels": LABELS, "variable_value_labels": VALUES} if "sex" in frame else {}
    pyreadstat.write_dta(frame, path, variable_format=formats, **about, **more)


WRITERS: dict[str, Callable[..., None]] = {"sas7bdat": _sas, "xpt": _xpt, "sav": _sav, "zsav": _zsav, "dta": _dta}


class Datafile:
    def __init__(self, reader: Reader, host: Host, folder: Path) -> None:
        self.reader, self.host, self.path = reader, host, folder / "table"

    def read(self, kind: str, **asked: Any) -> Answer:
        return self.reader.read(self.host.grant(self.path.name), kind, limit=1, **asked)

    def facts(self) -> dict[str, Any]:
        answer = self.read("facts")
        assert answer.status == 200, answer.json
        assert answer.json["viewer"] == "table"
        [table] = answer.json["tables"]
        assert table["name"] == ""
        found: dict[str, Any] = table
        return found

    def rows(self, first: int = 0, count: int = ROWS, columns: list[int] | None = None) -> list[list[Any]]:
        places = columns or list(range(len(self.facts()["columns"])))
        answer = self.read("rows", table="", columns=places, **{"from": first, "count": count})
        assert answer.status == 200, answer.json
        found: list[list[Any]] = answer.json["columns"]
        return found


@pytest.fixture
def table(reader: Reader, host: Host, files: Path) -> Iterator[Datafile]:
    made = Datafile(reader, host, files)
    yield made
    made.path.unlink(missing_ok=True)


@pytest.mark.parametrize("form", WRITERS)
def test_the_same_table_from_each_program(table: Datafile, form: str) -> None:
    WRITERS[form](table.path, FRAME)
    before = table.reader.next_line()
    facts = table.facts()
    assert table.reader.line(before)["format"] == form.removeprefix("z")
    assert facts["rows"] == ROWS
    columns = {column["name"].lower(): column for column in facts["columns"]}
    assert {name: column["kind"] for name, column in columns.items()} == {
        "name": "text",
        "size": "number",
        "day": "text",
        "moment": "text",
        "sex": "number",
    }
    assert columns["sex"]["label"] == "Sex of the person"
    has_labels = form in ("sav", "zsav", "dta")
    assert columns["sex"].get("labels") == ([{"value": 1, "label": "Male"}, {"value": 2, "label": "Female"}] if has_labels else None)
    assert "label" not in columns["size"]
    assert table.rows() == SHOWN


@pytest.mark.parametrize("form", WRITERS)
def test_rows_in_the_middle(table: Datafile, form: str) -> None:
    frame = pd.DataFrame({"at": [float(at) for at in range(30_000)], "text": [f"row {at}" for at in range(30_000)]})
    WRITERS[form](table.path, frame)
    assert table.facts()["rows"] == 30_000
    assert table.rows(20_000, 3) == [[20_000, 20_001, 20_002], ["row 20000", "row 20001", "row 20002"]]
    assert table.rows(29_999, 10, [1]) == [["row 29999"]]
    assert table.rows(30_000, 10, [1, 0]) == [[], []]


@pytest.mark.parametrize(
    ("form", "code", "value", "shown"),
    [
        ("sas7bdat", "DATE9.", 0, "1960-01-01"),
        ("sas7bdat", "E8601DA10.", 1, "1960-01-02"),
        ("sas7bdat", "YYMMDDN8.", -1, "1959-12-31"),
        ("sas7bdat", "DATETIME22.3", 0.5, "1960-01-01T00:00:00.500000"),
        ("sas7bdat", "TIME8.", 108_000, "30:00:00"),
        ("sas7bdat", "MONYY7.", 100, 100),
        ("sas7bdat", "DATE9.", 1e7, "10000000.0"),
        ("sav", "DATE11", 86_400, "1582-10-15"),
        ("sav", "DATETIME20", 1, "1582-10-14T00:00:01"),
        ("sav", "DTIME12", 90_000, "25:00:00"),
        ("sav", "QYR8", 86_400, 86_400),
        ("dta", "%td", 0, "1960-01-01"),
        ("dta", "%tdCCYY-NN-DD", 1, "1960-01-02"),
        ("dta", "%tc", 1_000, "1960-01-01T00:00:01"),
        ("dta", "%tcHH:MM:SS", 1_000, "00:00:01"),
        # The clock of a moment, and not the hours since 1960.
        ("dta", "%tcHH:MM:SS", 112_500_000, "07:15:00"),
        ("dta", "%tcHH:MM", -1_000, "23:59:59"),
        ("dta", "%tcDDmonCCYY_HH:MM:SS", 1_000, "1960-01-01T00:00:01"),
        ("dta", "%tC", 1_000, 1_000),
        ("dta", "%tq", 7, 7),
        ("dta", "%9.0g", 7, 7),
    ],
)
def test_the_formats_of_a_number(table: Datafile, form: str, code: str, value: float, shown: Any) -> None:
    WRITERS[form](table.path, pd.DataFrame({"a": [float(value), None]}), {"a": code})
    assert table.rows(0, 2) == [[shown, None]]
    assert table.facts()["columns"][0]["kind"] == ("text" if isinstance(shown, str) else "number")


def test_a_code_for_a_missing_value(table: Datafile) -> None:
    _sav(table.path, pd.DataFrame({"a": [1.0, 999.0], "b": ["x", "none"]}), missing_ranges={"a": [999], "b": ["none"]})
    assert table.rows(0, 2) == [[1, None], ["x", None]]


def test_a_letter_for_a_missing_value(table: Datafile) -> None:
    _dta(table.path, pd.DataFrame({"a": [1.0, "b"]}), missing_user_values={"a": ["b"]})
    assert table.rows(0, 2) == [[1, None]]


def test_the_whole_numbers_of_stata(table: Datafile) -> None:
    # The library writes 64 bits as a number with a fraction.
    _dta(table.path, pd.DataFrame({"a": np.array([1, 2], "i4")}))
    assert (table.facts()["columns"][0]["kind"], table.rows(0, 2)) == ("integer", [[1, 2]])


def test_a_transport_file_with_two_tables(table: Datafile) -> None:
    _xpt(table.path, pd.DataFrame({"a": [1.0]}))
    data = table.path.read_bytes()
    member = data.index(b"HEADER RECORD*******MEMB")
    table.path.write_bytes(data + data[member:])
    assert table.read("facts").refusal == UNSUPPORTED


@pytest.mark.parametrize(("name", "text"), [("CP437", "é"), ("CP852", "ő"), ("CP949", "한"), ("CP932", "日"), ("CP866", "Ж")])
def test_text_that_is_not_in_unicode(table: Datafile, name: str, text: str) -> None:
    """The C library loads the table of a set of characters from a file, which the locked process cannot open."""
    letter = text.encode(name)
    _sav(table.path, pd.DataFrame({"a": ["caf" + "_" * len(letter)]}))
    data = table.path.read_bytes()
    assert data.count(b"UTF-8") == 1
    # The name of the set of characters is a record with its length, and this name has the same one.
    table.path.write_bytes(data.replace(b"UTF-8", name.encode()).replace(b"caf" + b"_" * len(letter), b"caf" + letter))
    assert table.rows(0, 1) == [[f"caf{text}"]]


@pytest.mark.parametrize("form", [*WRITERS, "old dta"])
def test_a_file_that_is_cut(table: Datafile, form: str) -> None:
    frame = pd.DataFrame({"at": [float(at) for at in range(5_000)], "text": [f"row {at}" for at in range(5_000)]})
    if form == "old dta":
        _dta(table.path, frame, version=8)
    else:
        WRITERS[form](table.path, frame)
    data = table.path.read_bytes()
    for part in range(1, 10):
        table.path.write_bytes(data[: len(data) * part // 10])
        for asked in ({"kind": "facts"}, {"kind": "rows", "table": "", "columns": [0], "from": 4_990, "count": 10}):
            answer = table.read(**asked)
            # An XPT file does not say how many rows it has.
            assert answer.refusal == UNSUPPORTED or form == "xpt", (part, asked)


def test_another_name_of_the_table(table: Datafile) -> None:
    _dta(table.path, FRAME)
    for asked in ({"table": "a", "columns": [0]}, {"table": "", "columns": [5]}):
        assert table.read("rows", **asked, **{"from": 0, "count": 1}).refusal == (404, "not_found")
    assert table.read("map", map="a").refusal == (404, "not_found")
