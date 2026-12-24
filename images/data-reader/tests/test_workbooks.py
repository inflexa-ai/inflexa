"""The sheets of a workbook as tables. The numbers are the ones that openpyxl wrote, and the older formats come from calamine."""

import datetime as d
import io
import struct
import zipfile
from collections.abc import Callable
from pathlib import Path
from typing import Any

import openpyxl
import pytest

from data_reader.limits import MIB
from tests.client import Answer, Reader
from tests.host import Host

FOLDER = Path(__file__).parent / "workbooks"
DATED = ["date.xlsx", "date.xlsb", "date.xls", "date_1904.xlsx", "date_1904.xlsb", "date_1904.xls"]
SAME = ["any_sheets.xlsx", "any_sheets.xlsb", "any_sheets.xls", "any_sheets.ods"]


def grant(host: Host, data: bytes, name: str = "book.xlsx") -> str:
    (host.folder / name).write_bytes(data)
    return host.grant(name)


def book(fill: Callable[[Any], None]) -> bytes:
    out, made = io.BytesIO(), openpyxl.Workbook()
    fill(made)
    made.save(out)
    return out.getvalue()


def sheet(*rows: list[Any]) -> bytes:
    def fill(made: Any) -> None:
        for row in rows:
            made.active.append(row)

    return book(fill)


def facts(reader: Reader, granted: str) -> Any:
    answer = reader.read(granted, "facts")
    assert (answer.status, answer.json.get("viewer")) == (200, "table")
    return answer.json["tables"]


def rows(reader: Reader, granted: str, columns: list[int], first: int = 0, count: int = 100, table: str = "Sheet") -> Answer:
    asked: dict[str, Any] = {"table": table, "columns": columns, "from": first, "count": count}
    return reader.read(granted, "rows", **asked)


def test_each_type_of_a_cell(reader: Reader, host: Host) -> None:
    columns: list[tuple[str, str, list[Any], list[Any]]] = [
        ("text", "text", ["a", None, "é"], ["a", None, "é"]),
        ("whole", "integer", [1, None, -3], [1, None, -3]),
        ("number", "number", [0.1, 1e-300, 2], [0.1, 1e-300, 2]),
        ("large", "number", [2.0**53 + 2, 1, None], [2**53 + 2, 1, None]),
        ("mixed", "text", [1, 2.5, "x"], ["1", "2.5", "x"]),
        ("flag", "text", [True, None, False], ["true", None, "false"]),
        ("day", "text", [d.date(2026, 1, 31), None, d.date(1969, 12, 31)], ["2026-01-31", None, "1969-12-31"]),
        ("moment", "text", [d.datetime(2026, 1, 31, 12, 0, 5), None, None], ["2026-01-31T12:00:05", None, None]),
        ("clock", "text", [d.time(8, 30), None, None], ["08:30:00", None, None]),
        ("long", "text", [d.timedelta(hours=30, seconds=7), None, None], ["30:00:07", None, None]),
        ("error", "text", ["#N/A", "=1/0", None], [None, None, None]),
        ("few", "number", [0.5, "#N/A", None], [0.5, None, None]),
    ]
    granted = grant(host, sheet([name for name, *_ in columns], *map(list, zip(*(values for _, _, values, _ in columns), strict=True))))
    assert facts(reader, granted) == [{"name": "Sheet", "rows": 3, "columns": [{"name": name, "kind": kind} for name, kind, *_ in columns]}]
    answer = rows(reader, granted, list(range(len(columns))))
    assert answer.headers["Content-Type"] == "application/json"
    assert answer.json == {"from": 0, "count": 3, "columns": [expected for *_, expected in columns]}


@pytest.mark.parametrize(
    ("first", "names", "count"),
    [
        (["gene", None, "padj"], ["gene", "B", "padj"], 1),
        ([None, "cell1", "cell2"], ["A", "cell1", "cell2"], 1),
        (["same", "same", "x"], ["same", "same", "x"], 1),
        (["Table S1", None, None], ["A", "B", "C"], 2),
        ([None, None, "Low coverage"], ["A", "B", "C"], 2),
        (["gene", 2024, "padj"], ["A", "B", "C"], 2),
        ([1, 2, 3], ["A", "B", "C"], 2),
    ],
)
def test_the_names_of_the_columns(reader: Reader, host: Host, first: list[Any], names: list[str], count: int) -> None:
    granted = grant(host, sheet(first, [1, 2, 3]))
    [table] = facts(reader, granted)
    assert ([column["name"] for column in table["columns"]], table["rows"]) == (names, count)
    texts = [
        [None if cell is None else str(cell) for cell in pair] for pair in zip(*([first] if count == 2 else []), [1, 2, 3], strict=True)
    ]
    assert [
        [None if cell is None else str(cell) for cell in column] for column in rows(reader, granted, [0, 1, 2]).json["columns"]
    ] == texts


def test_one_column_with_a_name(reader: Reader, host: Host) -> None:
    granted = grant(host, sheet(["gene"], ["TP53"]))
    assert facts(reader, granted) == [{"name": "Sheet", "rows": 1, "columns": [{"name": "gene", "kind": "text"}]}]


def test_a_title_above_a_table_that_starts_lower(reader: Reader, host: Host) -> None:
    def fill(made: Any) -> None:
        for place, value in {"AA3": "Table S1", "AA4": "gene", "AB4": "p", "AA5": "TP53", "AB5": 0.5}.items():
            made.active[place] = value

    granted = grant(host, book(fill))
    assert facts(reader, granted) == [
        {"name": "Sheet", "rows": 3, "columns": [{"name": "AA", "kind": "text"}, {"name": "AB", "kind": "text"}]}
    ]
    assert rows(reader, granted, [1, 0]).json["columns"] == [[None, "p", "0.5"], ["Table S1", "gene", "TP53"]]


def test_a_table_with_names_that_starts_lower(reader: Reader, host: Host) -> None:
    def fill(made: Any) -> None:
        for place, value in {"B3": "gene", "C3": "p", "B4": "TP53", "C4": 0.5}.items():
            made.active[place] = value

    granted = grant(host, book(fill))
    [table] = facts(reader, granted)
    assert (table["rows"], table["columns"]) == (1, [{"name": "gene", "kind": "text"}, {"name": "p", "kind": "number"}])
    assert rows(reader, granted, [0, 1]).json["columns"] == [["TP53"], [0.5]]


def test_the_sheets_of_a_workbook(reader: Reader, host: Host) -> None:
    def fill(made: Any) -> None:
        made.active.append(["a", "b"])
        made.create_sheet("Empty")
        made.create_chartsheet("Chart")
        hidden = made.create_sheet("Hidden")
        hidden.append([1])
        hidden.sheet_state = "veryHidden"
        made.create_sheet("Last é").append([2, 3])

    granted = grant(host, book(fill))
    assert [(table["name"], table["rows"], len(table["columns"])) for table in facts(reader, granted)] == [
        ("Sheet", 0, 2),
        ("Hidden", 1, 1),
        ("Last é", 1, 2),
    ]
    assert rows(reader, granted, [1], table="Last é").json["columns"] == [[3]]
    assert rows(reader, granted, [0]).json == {"from": 0, "count": 0, "columns": [[]]}


@pytest.mark.parametrize("second", ["create_sheet", "create_chartsheet"])
def test_two_sheets_with_one_name(reader: Reader, host: Host, second: str) -> None:
    """Excel makes no such workbook. A read could not name the second one, and the library finds each sheet by its name."""

    def fill(made: Any) -> None:
        made.active.append([1])
        getattr(made, second)("Other")._WorkbookChild__title = "Sheet"

    assert reader.read(grant(host, book(fill)), "facts").refusal == (422, "unsupported")


def test_a_workbook_with_no_cell(reader: Reader, host: Host) -> None:
    assert facts(reader, grant(host, book(lambda _: None))) == []


@pytest.mark.parametrize("name", SAME)
def test_the_same_table_in_each_format(reader: Reader, host: Host, name: str) -> None:
    granted, at = grant(host, (FOLDER / name).read_bytes(), name), reader.next_line()
    [table] = facts(reader, granted)
    kinds = [{"name": "A", "kind": "text"}, {"name": "B", "kind": "integer"}]
    assert (table["name"], table["columns"]) == ("Visible", kinds)
    found = rows(reader, granted, [0, 1], table="Visible").json["columns"]
    assert found == [["1", "3", "5", None, "This workbook contains 4 sheets: Visible, Hidden, VeryHidden and Chart"], [2, 4, 6, None, None]]
    assert reader.line(at)["format"] == name.rpartition(".")[2]


@pytest.mark.parametrize("name", DATED)
def test_the_same_date_in_each_format_and_calendar(reader: Reader, host: Host, name: str) -> None:
    granted = grant(host, (FOLDER / name).read_bytes(), name)
    assert rows(reader, granted, [0, 1], table="Sheet1").json["columns"] == [["2021-01-01", "2021-01-02", "255:10:10"], [15, 16, 17]]


def test_dates_of_an_ods(reader: Reader, host: Host) -> None:
    granted = grant(host, (FOLDER / "date.ods").read_bytes(), "date.ods")
    assert rows(reader, granted, [0], count=4, table="Sheet1").json["columns"] == [
        ["2021-01-01", "2021-01-01T10:10:10", "10:10:10", "10:10:10.123456"]
    ]


def ods(*rows: list[tuple[str, str]], kind: str = "spreadsheet", extra: bytes = b"") -> bytes:
    """An ODS file. Each cell is the type and the value of its element."""
    spaces = " ".join(f'xmlns:{name}="urn:oasis:names:tc:opendocument:xmlns:{name}:1.0"' for name in ("office", "table", "text"))
    cells = {
        "time": '<table:table-cell office:value-type="time" office:time-value="{}"/>',
        "string": '<table:table-cell office:value-type="string"><text:p>{}</text:p></table:table-cell>',
    }
    filled = ("".join(cells[form].format(value) for form, value in row) for row in rows)
    body = "".join(f"<table:table-row>{row}</table:table-row>" for row in filled)
    sheets = f'<office:spreadsheet><table:table table:name="Sheet">{body}</table:table></office:spreadsheet>'
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w") as made:
        made.writestr("mimetype", f"application/vnd.oasis.opendocument.{kind}")
        made.writestr("META-INF/manifest.xml", '<manifest xmlns="urn:oasis:names:tc:opendocument:xmlns:manifest:1.0"/>')
        made.writestr("content.xml", f"<office:document-content {spaces}><office:body>{sheets}</office:body></office:document-content>")
        made.writestr("Pictures/a.raw", extra)
    return out.getvalue()


def test_durations_of_an_ods(reader: Reader, host: Host) -> None:
    """The library gives a long duration as its text in the file, and does not say that it is one. Thus it stays as it is."""
    times = ["PT08H30M00S", "PT30H00M00S", "-PT25H00M00S", "P1DT6H"]
    granted = grant(host, ods(*([("time", time), ("string", "PT30H00M00S")] for time in times)), "long.ods")
    [table] = facts(reader, granted)
    assert (table["rows"], [column["name"] for column in table["columns"]]) == (4, ["A", "B"])
    assert rows(reader, granted, [0, 1]).json["columns"] == [["08:30:00", *times[1:]], 4 * ["PT30H00M00S"]]


def test_a_window_of_a_sheet(reader: Reader, host: Host) -> None:
    granted = grant(host, sheet(["n", "t"], *([at, f"t{at}"] for at in range(500))))
    assert rows(reader, granted, [1, 0], 498, 10).json == {"from": 498, "count": 2, "columns": [["t498", "t499"], [498, 499]]}
    assert rows(reader, granted, [0], 500, 1).json == {"from": 500, "count": 0, "columns": [[]]}


def test_a_kind_that_a_later_row_decides(reader: Reader, host: Host) -> None:
    """The window has only numbers, and the facts say text."""
    granted = grant(host, sheet(["n", "t"], [1, "a"], [2, "b"], ["x", "c"]))
    assert rows(reader, granted, [0], 0, 1).json["columns"] == [["1"]]


@pytest.mark.parametrize("asked", [{"table": "Other"}, {"columns": [2]}])
def test_a_place_that_is_not_there(reader: Reader, host: Host, asked: dict[str, Any]) -> None:
    granted = grant(host, sheet(["a", "b"], [1, 2]))
    assert rows(reader, granted, **{"columns": [0], **asked}).refusal == (404, "not_found")
    assert reader.read(granted, "map", map="a").refusal == (404, "not_found")


def test_texts_that_do_not_fit_into_one_answer(reader: Reader, host: Host) -> None:
    granted = grant(host, sheet(["a", "b"], *([f"{at} " + 30_000 * "é", at] for at in range(120))))
    first = rows(reader, granted, [0, 1], 0, 120).json
    assert 0 < first["count"] < 120
    assert first["columns"][1] == list(range(first["count"]))
    assert rows(reader, granted, [1], first["count"], 1).json["columns"] == [[first["count"]]]


def pictures() -> bytes:
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w") as made:
        made.writestr("xl/picture.raw", bytes(100 * MIB))
    return out.getvalue()


@pytest.mark.parametrize("made", [pictures, lambda: ods([("string", "a")], kind="text", extra=bytes(100 * MIB))])
def test_another_zip_is_not_fetched(reader: Reader, host: Host, made: Callable[[], bytes]) -> None:
    granted, at = grant(host, made(), "pictures.zip"), reader.next_line()
    assert reader.read(granted, "facts").refusal == (422, "unsupported")
    assert reader.line(at)["storage_bytes"] < 10 * MIB


def with_sheet(text: Callable[[Any], None], declared: int | None = None) -> bytes:
    """A good workbook with another first sheet, and with another size of it in the list of the ZIP."""
    out = io.BytesIO()
    with zipfile.ZipFile(io.BytesIO(sheet([1]))) as good, zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED, compresslevel=1) as made:
        for part in good.infolist():
            with made.open(part.filename, "w") as part_out:
                if part.filename == "xl/worksheets/sheet1.xml":
                    text(part_out)
                else:
                    part_out.write(good.read(part))
    data = bytearray(out.getvalue())
    if declared is not None:
        at = data.rindex(b"xl/worksheets/sheet1.xml") - 46
        assert data[at : at + 4] == b"PK\1\2"
        struct.pack_into("<I", data, at + 24, declared)
    return bytes(data)


def many_cells(out: Any) -> None:
    out.write(b'<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>')
    for _ in range(300):
        out.write(b"<row>" + 60_000 * b"<c><v>1</v></c>" + b"</row>")
    out.write(b"</sheetData></worksheet>")


def test_a_part_that_unpacks_above_the_bound(reader: Reader, host: Host) -> None:
    """The reader knows the size from the list, thus the sheet is not unpacked."""
    data = with_sheet(many_cells)
    with zipfile.ZipFile(io.BytesIO(data)) as made:
        size = made.getinfo("xl/worksheets/sheet1.xml").file_size
    granted, at = grant(host, data), reader.next_line()
    assert reader.read(granted, "facts").refusal == (422, "too-large")
    line = reader.line(at)
    assert (line["reason"], line["needed_bytes"]) == ("address_space", size)


def test_two_parts_with_one_name(reader: Reader, host: Host) -> None:
    """The second one is small, and the library takes the one that it finds."""
    out = io.BytesIO(with_sheet(many_cells))
    with pytest.warns(UserWarning, match="Duplicate name"), zipfile.ZipFile(out, "a") as made:
        made.writestr("xl/worksheets/sheet1.xml", "<worksheet/>")
    granted, at = grant(host, out.getvalue()), reader.next_line()
    assert reader.read(granted, "facts").refusal == (422, "too-large")
    assert reader.line(at)["needed_bytes"] > 256 * MIB


def test_a_list_that_lies_about_a_size(reader: Reader, host: Host) -> None:
    at = reader.next_line()
    assert reader.read(grant(host, with_sheet(many_cells, declared=100)), "facts").refusal == (422, "unsupported")
    assert reader.line(at)["needed_bytes"] is None
    assert reader.read(host.grant("by_cell.h5ad"), "facts").status == 200


def test_a_cell_that_is_far_away(reader: Reader, host: Host) -> None:
    def fill(made: Any) -> None:
        made.active["A1"], made.active["XFD1048576"] = 1, 2

    assert reader.read(grant(host, book(fill)), "facts").status == 422


@pytest.mark.parametrize("name", ["date.xls", "date.xlsx"])
def test_a_workbook_above_the_bound(reader: Reader, host: Host, name: str) -> None:
    """The size comes before the list of a ZIP file, because the list can be as large as the file."""
    data, name = (FOLDER / name).read_bytes(), f"huge_{name}"
    with (host.folder / name).open("wb") as out:
        out.write(data[:8])
        out.seek(129 * MIB - len(data))
        out.write(data)
    at = reader.next_line()
    assert reader.read(host.grant(name), "facts").refusal == (422, "too-large")
    line = reader.line(at)
    assert (line["reason"], line["needed_bytes"]) == ("source_bytes", 129 * MIB)
    assert line["storage_bytes"] <= MIB


def test_a_large_mimetype_that_says_that_it_is_small(reader: Reader, host: Host) -> None:
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w") as made:
        made.writestr("mimetype", b"application/vnd.oasis.opendocument.spreadsheet".ljust(50 * MIB))
    data = bytearray(out.getvalue())
    struct.pack_into("<I", data, data.rindex(b"mimetype") - 46 + 24, 46)
    granted, at = grant(host, bytes(data), "large.ods"), reader.next_line()
    assert reader.read(granted, "facts").refusal == (422, "unsupported")
    assert reader.line(at)["storage_bytes"] < 10 * MIB


@pytest.mark.parametrize("name", [*SAME, "date.xls"])
def test_a_cut_workbook(reader: Reader, host: Host, name: str) -> None:
    data = (FOLDER / name).read_bytes()
    assert reader.read(grant(host, data[: len(data) // 2], f"cut_{name}"), "facts").refusal == (422, "unsupported")


def test_a_text_with_the_name_of_a_workbook(reader: Reader, host: Host) -> None:
    assert reader.read(grant(host, b"gene\tp\nTP53\t0.5\n", "table.xls"), "facts").refusal == (422, "unsupported")


@pytest.mark.parametrize("name", ["password_protected.xlsx", "password_protected.xls", "password_protected.ods"])
def test_a_workbook_with_a_password(reader: Reader, host: Host, name: str) -> None:
    assert reader.read(grant(host, (FOLDER / name).read_bytes(), name), "facts").refusal == (422, "unsupported")


@pytest.mark.parametrize("part", ["word/document.xml", "content.xml", "xl/other.xml", "xl/workbook.xml"])
def test_a_document_that_is_no_workbook(reader: Reader, host: Host, part: str) -> None:
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w") as made:
        made.writestr("mimetype", "application/vnd.oasis.opendocument.text")
        made.writestr(part, "<a/>")
    assert reader.read(grant(host, out.getvalue(), "letter.odt"), "facts").refusal == (422, "unsupported")
