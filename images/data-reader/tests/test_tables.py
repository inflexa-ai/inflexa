"""The tables and the summaries of files of R. `tests/r/make.R` has the values."""

import json
import lzma
import struct
import tracemalloc
from pathlib import Path
from typing import Any

import numpy as np
import pytest

from data_reader import limits, objects, r, tables
from data_reader.errors import ReadError
from data_reader.r import Part, RFile
from data_reader.report import Report
from data_reader.request import Read
from data_reader.viewers import answer_of
from data_reader.warm import Held
from tests.client import Reader
from tests.host import Host
from tests.test_cells_r import TRUTH, opened
from tests.test_r import integers

FOLDER = Path(__file__).parent / "r"
TYPES: list[tuple[str, str, list[Any]]] = [
    ("factor", "text", ["x", None, "y"]),
    ("text", "text", ["a", None, "é"]),
    ("flag", "text", ["true", None, "false"]),
    ("whole", "integer", [1, None, -3]),
    ("number", "number", [0.1, None, "Infinity"]),
    ("other", "number", ["NaN", "-Infinity", 1e300]),
    ("day", "text", ["2026-01-31", None, "1969-12-31"]),
    ("time", "text", ["2026-01-31T12:00:00Z", None, "1969-12-31T23:59:59Z"]),
    ("large", "text", ["9007199254740993", None, "-9223372036854775807"]),
    ("long", "integer", [4, None, -5]),
    ("list", "text", ["<list>"] * 3),
    ("unit", "text", ["<difftime>"] * 3),
]


def rows(reader: Reader, grant: str, table: str, columns: list[int], first: int, count: int) -> Any:
    asked: dict[str, Any] = {"table": table, "columns": columns, "from": first, "count": count}
    return reader.read(grant, "rows", **asked)


@pytest.mark.parametrize("name", ["types.rds", "types_plain.rds", "types_bzip2.rds", "types_xz.rds", "types_version_2.rds"])
def test_each_type_of_a_column(reader: Reader, host: Host, name: str) -> None:
    grant = opened(host, name)
    [table] = reader.read(grant, "facts").json["tables"]
    assert table == {"name": "", "rows": 3, "columns": [{"name": name, "kind": kind} for name, kind, _ in TYPES]}
    answer = rows(reader, grant, "", list(range(len(TYPES))), 0, 3)
    assert answer.headers["Content-Type"] == "application/json"
    assert answer.json == {"from": 0, "count": 3, "columns": [values for _, _, values in TYPES]}


def test_a_window_of_a_table(reader: Reader, host: Host) -> None:
    grant = opened(host, "types.rds")
    assert rows(reader, grant, "", [3, 0], 2, 100).json == {"from": 2, "count": 1, "columns": [[-3], ["y"]]}
    assert rows(reader, grant, "", [6, 1, 9], 1, 1).json == {"from": 1, "count": 1, "columns": [[None], [None], [None]]}
    assert rows(reader, grant, "", [1], 2, 1).json["columns"] == [["é"]]
    assert rows(reader, grant, "", [1], 3, 5).json == {"from": 3, "count": 0, "columns": [[]]}


def test_two_tables_in_one_file(reader: Reader, host: Host) -> None:
    grant = opened(host, "tables.RData")
    facts = reader.read(grant, "facts").json
    assert facts["viewer"] == "table"
    assert [(table["name"], table["rows"], len(table["columns"])) for table in facts["tables"]] == [("first", 2, 3), ("second", 3, 6)]
    # The rows of the second one have names.
    assert facts["tables"][1]["columns"][0] == {"name": "", "kind": "text"}
    assert rows(reader, grant, "second", [0, 5], 1, 2).json["columns"] == [
        ["cell2", "cell3"],
        [None if text == "NA" else text for text in TRUTH["text"][1:3]],
    ]


def test_a_question_about_each_type_of_a_column(reader: Reader, host: Host) -> None:
    grant = opened(host, "types.rds")
    for name, kind, values in TYPES:
        numbers = [name] if kind != "text" else []
        # The names of the groups are texts, and a column of fractions has no groups.
        by = None if kind == "number" else name
        answer = reader.read(grant, "aggregate", table="", by=by, measures=numbers, filters=[], part=0).json
        assert answer["matching"] == 3, name
        if by is None:
            [group] = answer["groups"]
            assert group["measures"][0]["count"] == sum(value not in (None, "NaN") for value in values), name
        else:
            assert {group["name"] for group in answer["groups"]} == {None if one in (None, "", "NA") else str(one) for one in values}, name


def test_a_question_about_one_of_two_tables(reader: Reader, host: Host) -> None:
    grant = opened(host, "tables.RData")
    one = {"kind": "set", "column": "", "values": ["cell2"], "exclude": False}
    asked: dict[str, Any] = {"by": None, "measures": [], "filters": [one], "part": 0}
    assert reader.read(grant, "aggregate", table="second", **asked).json == {
        **{"rows": 3, "matching": 1, "parts": 1},
        "groups": [{"name": None, "count": 1, "measures": []}],
    }
    assert reader.read(grant, "aggregate", table="third", **asked).refusal == (404, "not_found")


def test_two_tables_with_one_name() -> None:
    twice = [tables.Table("a", 1, []), tables.Table("a", 2, [])]
    file: Any = None
    with pytest.raises(ReadError, match="bad_request"):
        tables.answer(file, twice, Read("aggregate", 1, table="a"))


def test_a_matrix(reader: Reader, host: Host) -> None:
    grant = opened(host, "matrix.rds")
    [table] = reader.read(grant, "facts").json["tables"]
    assert (table["rows"], len(table["columns"])) == (15, 121)
    assert table["columns"][:2] == [{"name": "", "kind": "text"}, {"name": "cell1", "kind": "number"}]
    answer = rows(reader, grant, "", [0, 1, 120], 14, 1).json
    assert answer["columns"] == [["GENE15"], [float(TRUTH["last_count"][0])], [float(TRUTH["last_count"][119])]]


@pytest.mark.parametrize(
    ("asked", "expected"),
    [
        ({"table": "other", "columns": [0], "from": 0, "count": 1}, (404, "not_found")),
        ({"table": "", "columns": [12], "from": 0, "count": 1}, (404, "not_found")),
        ({"table": "", "columns": [0, 1 << 40], "from": 0, "count": 1}, (404, "not_found")),
        ({"table": "", "columns": [], "from": 0, "count": 1}, (400, "bad_request")),
        ({"table": "", "columns": [1, 0, 1], "from": 0, "count": 1}, (400, "bad_request")),
        ({"table": "", "columns": [-1], "from": 0, "count": 1}, (400, "bad_request")),
        ({"table": "", "columns": [True], "from": 0, "count": 1}, (400, "bad_request")),
        ({"table": "", "columns": [0], "from": -1, "count": 1}, (400, "bad_request")),
        ({"table": "", "columns": [0], "from": 1 << 60, "count": 1}, (400, "bad_request")),
        ({"table": "", "columns": [0], "from": 0, "count": 0}, (400, "bad_request")),
        ({"table": "", "columns": [0, 1], "from": 0, "count": 100_001}, (400, "bad_request")),
        ({"table": 0, "columns": [0], "from": 0, "count": 1}, (400, "bad_request")),
        ({"table": "", "columns": [0], "from": 0}, (400, "bad_request")),
    ],
)
def test_a_read_of_rows_with_a_wrong_form(reader: Reader, host: Host, asked: dict[str, Any], expected: tuple[int, str]) -> None:
    assert reader.read(opened(host, "types.rds"), "rows", **asked).refusal == expected


@pytest.mark.parametrize("name", ["types.rds", "model.rds"])
@pytest.mark.parametrize("asked", [{"kind": "map", "map": "umap"}, {"kind": "column", "column": "n"}, {"kind": "features", "text": "a"}])
def test_a_read_of_another_viewer(reader: Reader, host: Host, name: str, asked: dict[str, Any]) -> None:
    assert reader.read(opened(host, name), **asked).refusal == (404, "not_found")


def test_a_study_has_no_rows(reader: Reader, host: Host) -> None:
    for grant in (host.grant("by_cell.h5ad"), opened(host, "seurat_v5.rds")):
        assert rows(reader, grant, "", [0], 0, 1).refusal == (404, "not_found")


# A stream of R that the test writes


def text(*values: str) -> bytes:
    encoded = [value.encode() for value in values]
    return integers(r.TEXT, len(values)) + b"".join(integers(r.CHAR | 1 << 15, len(value)) + value for value in encoded)


def attributes(**values: bytes) -> bytes:
    pairs = (integers(r.PAIRS | 1 << 10, r.SYMBOL, r.CHAR, len(name)) + name.encode() + value for name, value in values.items())
    return b"".join(pairs) + integers(r.NOTHING)


def stream(top: bytes) -> bytes:
    return b"X\n" + integers(3, 0x40602, 0x30500, 5) + b"UTF-8" + top


def data_frame(rows: int, **columns: bytes) -> bytes:
    about = {"names": text(*columns), "class": text("data.frame"), "row.names": integers(r.INTEGER, 2, -(1 << 31), -rows)}
    # The names of the attributes have a point, which a name of an argument cannot have.
    return stream(integers(r.LIST | 1 << 9, len(columns)) + b"".join(columns.values()) + attributes(**about))


def asked(data: bytes, read: Read) -> Any:
    return json.loads(answer_of(Held(data), "a.rds", read, Report()))


def window(first: int, count: int, *columns: int) -> Read:
    return Read("rows", 1, columns=columns or (0,), first=first, count=count)


def test_long_texts_give_fewer_rows() -> None:
    values = [f"{at:04d}" + "é" * 5_000 for at in range(1_000)]
    data = data_frame(1_000, long=text(*values), short=text(*(str(at) for at in range(1_000))))
    seen: list[str] = []
    while len(seen) < 1_000:
        body = answer_of(Held(data), "a.rds", window(len(seen), 1_000, 0, 1), Report())
        assert len(body) <= limits.ANSWER_BYTES
        answer = json.loads(body)
        assert (answer["from"], answer["count"]) == (len(seen), len(answer["columns"][0]))
        assert 300 < answer["count"] < 600 or len(seen) + answer["count"] == 1_000
        assert answer["columns"][1] == [str(at) for at in range(len(seen), len(seen) + answer["count"])]
        seen += answer["columns"][0]
    assert seen == values


def test_one_row_that_is_too_long() -> None:
    data = data_frame(2, long=text("a", "b" * limits.ANSWER_BYTES))
    assert asked(data, window(0, 2))["count"] == 1
    with pytest.raises(ReadError) as error:
        asked(data, window(1, 1))
    assert error.value.code == "too-large"


def test_two_columns_with_one_name() -> None:
    names = text("a", "a")
    one, two = integers(r.INTEGER, 2, 1, 2), integers(r.INTEGER, 2, 3, 4)
    about = attributes(**{"names": names, "class": text("data.frame"), "row.names": integers(r.INTEGER, 2, 7, 9)})
    data = stream(integers(r.LIST | 1 << 9, 2) + one + two + about)
    [table] = asked(data, Read("facts", 1))["tables"]
    # The filter of a table keeps the numbers of its rows, and R shows them.
    assert [column["name"] for column in table["columns"]] == ["", "a", "a"]
    assert asked(data, window(0, 2, 0, 1, 2))["columns"] == [[7, 9], [1, 2], [3, 4]]


@pytest.mark.parametrize("count", [1, 3, 6])
def test_a_column_with_another_length_gives_no_number(count: int) -> None:
    data = data_frame(2, a=integers(r.INTEGER, count, *range(count)))
    assert asked(data, Read("facts", 1))["tables"][0]["columns"] == [{"name": "a", "kind": "text"}]
    assert asked(data, window(0, 2))["columns"] == [["<integer>", "<integer>"]]


@pytest.mark.parametrize("seconds", [1e300, -1e300, 253_402_300_800.0, -62_167_219_201.0, float("inf")])
def test_a_time_outside_of_the_calendar(seconds: float) -> None:
    column = integers(r.REAL | 1 << 9, 1) + struct.pack(">d", seconds) + attributes(**{"class": text("POSIXct", "POSIXt")})
    assert asked(data_frame(1, a=column), window(0, 1))["columns"] == [["<POSIXct>"]]


@pytest.mark.parametrize("code", [0, 3, -1, (1 << 31) - 1])
def test_a_wrong_code_of_a_factor(code: int) -> None:
    column = integers(r.INTEGER | 1 << 9, 2, 1, code) + attributes(levels=text("x", "y"), **{"class": text("factor")})
    data = data_frame(2, a=column)
    assert asked(data, window(0, 1))["columns"] == [["x"]]
    with pytest.raises(ReadError) as error:
        asked(data, window(0, 2))
    assert error.value.code == "unsupported"


@pytest.mark.parametrize("size", [(2, 4), (3, 3), (-1, -6), (1, 5)])
def test_a_matrix_with_a_wrong_size(size: tuple[int, int]) -> None:
    good, bad = (
        stream(integers(r.INTEGER | 1 << 9, 6, *range(6)) + attributes(dim=integers(r.INTEGER, 2, *some))) for some in ((2, 3), size)
    )
    assert asked(good, window(1, 1, 0, 1, 2))["columns"] == [[1], [3], [5]]
    assert [column["name"] for column in asked(good, Read("facts", 1))["tables"][0]["columns"]] == ["[,1]", "[,2]", "[,3]"]
    with pytest.raises(ReadError) as error:
        asked(bad, Read("facts", 1))
    assert error.value.code == "unsupported"


# The summary


def test_the_summary_of_a_model(reader: Reader, host: Host) -> None:
    grant = opened(host, "model.rds")
    facts = reader.read(grant, "facts").json
    entries = {entry["path"]: (entry["type"], entry["size"]) for entry in facts.pop("entries")}
    assert facts == {"viewer": "summary", "format": "rds", "total": len(entries)}
    assert entries[""] == ("lm", None)
    assert entries["$coefficients"] == ("double", 16)
    assert entries["$qr"][0] == "qr"
    assert entries["$call"] == ("language", None)
    assert "$model$n" in entries
    reader.logged(format="rds", layout=None, cells=None, result="ok")


def test_two_studies_in_one_file(reader: Reader, host: Host) -> None:
    facts = reader.read(opened(host, "two_studies.RData"), "facts").json
    assert (facts["viewer"], facts["format"]) == ("summary", "rdata")
    assert [(entry["path"], entry["type"]) for entry in facts["entries"][:2]] == [("new", "Seurat"), ("old", "Seurat")]
    assert "new@assays$RNA" in [entry["path"] for entry in facts["entries"]]


@pytest.mark.parametrize("name", ["sparse.rds", "language.rds", "sequence.rds", "raw.rds"])
def test_the_summary_of_other_objects(reader: Reader, host: Host, name: str) -> None:
    facts = reader.read(opened(host, name), "facts").json
    assert (facts["viewer"], facts["total"]) == ("summary", len(facts["entries"]))
    expected = {
        "sparse.rds": ("@x", "double", 6240),
        "language.rds": ("[[1]]", "function", None),
        "sequence.rds": ("", "integer", 4_000_000),
        "raw.rds": ("[[1]]", "raw", 3),
    }
    assert expected[name] in [(entry["path"], entry["type"], entry["size"]) for entry in facts["entries"]]


def test_more_parts_than_the_summary_shows() -> None:
    facts = asked(stream(integers(r.LIST, 4_999) + integers(r.INTEGER, 1, 7) * 4_999), Read("facts", 1))
    assert (facts["total"], len(facts["entries"]), facts["entries"][-1]["path"]) == (5_000, 1_000, "[[999]]")


def test_no_value_is_in_a_summary() -> None:
    secret = stream(integers(r.LIST, 2) + text("a value of the file") + integers(r.INTEGER, 1, 123_456))
    body = json.dumps(asked(secret, Read("facts", 1)))
    assert "value of" not in body
    assert "123456" not in body


def test_the_places_of_texts_are_the_same_from_each_row() -> None:
    file = RFile(Held(lzma.decompress((FOLDER / "seurat_v3.rds").read_bytes())))
    names = (file.top.attributes or {})["meta.data"]
    texts: Part = (names.attributes or {})["row.names"]
    whole = file.texts(texts)
    for first in (0, 1, 119, 120, 500):
        assert list(file.some_texts(texts, first, 7)) == whole[first : first + 7]


def test_the_bound_of_an_exact_integer() -> None:
    edge = 1 << 53
    assert tables._is_exact(np.array([edge, -edge, -(1 << 63)]))
    assert not tables._is_exact(np.array([edge + 1]))
    assert not tables._is_exact(np.array([-edge - 1]))


def test_rows_that_a_filter_counted_have_no_names() -> None:
    about = {"names": text("a"), "class": text("data.frame"), "row.names": integers(r.INTEGER, 3, 1, 2, 3)}
    data = stream(integers(r.LIST | 1 << 9, 1, r.INTEGER, 3, 5, 6, 7) + attributes(**about))
    assert asked(data, Read("facts", 1))["tables"] == [{"name": "", "rows": 3, "columns": [{"name": "a", "kind": "integer"}]}]


def test_text_of_an_old_computer(reader: Reader, host: Host) -> None:
    """R marks a text of Windows as Latin-1."""
    column = integers(r.TEXT, 2, r.CHAR | 1 << 14, 5) + b"na\xefve" + integers(r.CHAR | 1 << 14, 1) + b"\x80"
    (host.folder / "latin.rds").write_bytes(data_frame(2, a=column))
    assert rows(reader, host.grant("latin.rds"), "", [0], 0, 2).json["columns"] == [["naïve", "€"]]


def test_a_factor_whose_missing_entries_are_a_level() -> None:
    """R says that such an entry is missing, for each place of the level."""
    levels = integers(r.TEXT, 3, r.CHAR | 1 << 15, 1) + b"a" + integers(r.CHAR, -1, r.CHAR | 1 << 15, 1) + b"b"
    column = integers(r.INTEGER | 1 << 9, 4, 1, 2, 3, -(1 << 31)) + attributes(levels=levels, **{"class": text("factor")})
    data = data_frame(4, a=column)
    assert asked(data, window(0, 4))["columns"] == [["a", None, "b", None]]
    file = RFile(Held(data))
    groups = objects.factor(file, (file.top.items or [])[0])
    assert (groups.names, groups.codes.tolist()) == (["a", "b"], [0, -1, 1, -1])


@pytest.mark.parametrize(
    ("kind", "names", "shown"),
    [
        (r.REAL, ("custom", "Date"), None),
        (r.REAL, ("custom", "integer64"), None),
        (r.REAL, ("custom", "POSIXct", "POSIXt"), None),
        (r.INTEGER, ("custom", "factor"), None),
        (r.REAL, ("Date", "custom"), None),
        (r.INTEGER, ("Date",), "1970-01-08"),
        # The dates of data.table.
        (r.INTEGER, ("IDate", "Date"), "1970-01-08"),
        (r.REAL, ("IDate", "Date"), None),
        (r.INTEGER, ("ordered", "factor"), "g"),
    ],
)
def test_a_class_that_the_reader_does_not_know(kind: int, names: tuple[str, ...], shown: str | None) -> None:
    number = integers(7) if kind == r.INTEGER else struct.pack(">d", 7)
    column = integers(kind | 1 << 9, 1) + number + attributes(levels=text(*"abcdefg"), **{"class": text(*names)})
    data = data_frame(1, a=column)
    assert asked(data, window(0, 1))["columns"] == [[shown or f"<{names[0]}>"]]
    assert asked(data, Read("facts", 1))["tables"][0]["columns"][0]["kind"] == "text"


def sequence(form: str, count: int, **about: bytes) -> bytes:
    """The numbers from 1 to the count, as R stores them: the name of the form, the count, the first number, and the step."""
    name = integers(r.PAIRS, r.SYMBOL, r.CHAR, len(form)) + form.encode() + integers(r.NOTHING)
    return integers(238) + name + integers(r.REAL, 3) + struct.pack(">3d", count, 1, 1) + attributes(**about)


def long_table(count: int, column: bytes) -> bytes:
    frame = {"names": text("a"), "class": text("data.frame"), "row.names": sequence("compact_intseq", count)}
    return stream(integers(r.LIST | 1 << 9, 1) + column + attributes(**frame))


@pytest.mark.parametrize("read", [Read("facts", 1), window(0, 1)])
def test_a_sequence_of_large_integers_is_refused_before_it_is_made(read: Read) -> None:
    column = sequence("compact_realseq", 1_000_000, **{"class": text("integer64")})
    tracemalloc.start()
    try:
        with pytest.raises(ReadError) as error:
            asked(long_table(1_000_000, column), read)
        assert error.value.code == "unsupported"
        assert tracemalloc.get_traced_memory()[1] < 1 << 20
    finally:
        tracemalloc.stop()


@pytest.mark.parametrize("form", ["compact_intseq", "compact_realseq"])
def test_a_long_sequence_takes_no_memory(form: str) -> None:
    count = 100_000_000
    data = long_table(count, sequence(form, count))
    tracemalloc.start()
    table = asked(data, Read("facts", 1))["tables"][0]
    answer = asked(data, window(count - 2, 5))
    peak = tracemalloc.get_traced_memory()[1]
    tracemalloc.stop()
    assert (table["rows"], len(table["columns"])) == (count, 1)
    assert answer == {"from": count - 2, "count": 2, "columns": [[count - 1, count]]}
    assert peak < 1 << 20


def test_a_large_column_of_large_integers_is_not_copied() -> None:
    count = 1_000_000
    column = integers(r.REAL | 1 << 9, count) + bytes(8 * count) + attributes(**{"class": text("integer64")})
    file = RFile(Held(data_frame(count, a=column)))
    found = tables.tables(file)
    tracemalloc.start()
    assert json.loads(tables.answer(file, found, window(count - 1, 1)))["columns"] == [[0]]
    peak = tracemalloc.get_traced_memory()[1]
    tracemalloc.stop()
    assert peak < 6 * count


@pytest.mark.parametrize("names", [integers(r.INTEGER, 2, -(1 << 31), -(1 << 31)), integers(r.LOGICAL, 2, -(1 << 31), 3)])
def test_a_table_with_a_wrong_count_of_rows(names: bytes) -> None:
    about = {"names": text("a"), "class": text("data.frame"), "row.names": names}
    with pytest.raises(ReadError) as error:
        asked(stream(integers(r.LIST | 1 << 9, 1, r.INTEGER, 1, 5) + attributes(**about)), Read("facts", 1))
    assert error.value.code == "unsupported"


def bioconductor(rows: bytes, *names: str) -> bytes:
    listed = integers(r.LIST | 1 << 9, 1, r.INTEGER, 3, 5, 6, 7) + attributes(names=text("a"))
    return stream(integers(r.OBJECT | 1 << 9) + attributes(rownames=text(*names), nrows=rows, listData=listed, **{"class": text("DFrame")}))


@pytest.mark.parametrize(
    ("rows", "names"),
    [
        (integers(r.INTEGER, 1, 3), "ab"),
        (integers(r.INTEGER, 1, 3), "abcd"),
        (integers(r.REAL, 1) + struct.pack(">d", float("nan")), "abc"),
        (integers(r.REAL, 1) + struct.pack(">d", 3.5), "abc"),
        (integers(r.INTEGER, 1, -1), "abc"),
        (integers(r.INTEGER, 0), "abc"),
        (integers(r.INTEGER, 2, 3, 3), "abc"),
    ],
)
def test_a_table_of_bioconductor_with_a_wrong_size(rows: bytes, names: str) -> None:
    good = bioconductor(integers(r.INTEGER, 1, 3), *"abc")
    assert asked(good, window(1, 2, 0, 1))["columns"] == [["b", "c"], [6, 7]]
    with pytest.raises(ReadError) as error:
        asked(bioconductor(rows, *names), Read("facts", 1))
    assert error.value.code == "unsupported"


@pytest.mark.parametrize("size", [(float("nan"), 3.0), (2.0, 3.0), (1.5, 4.0)])
def test_a_matrix_whose_size_is_not_of_integers(size: tuple[float, float]) -> None:
    dim = integers(r.REAL, 2) + struct.pack(">2d", *size)
    with pytest.raises(ReadError) as error:
        asked(stream(integers(r.INTEGER | 1 << 9, 6, *range(6)) + attributes(dim=dim)), Read("facts", 1))
    assert error.value.code == "unsupported"


def test_more_columns_than_an_answer_can_name() -> None:
    data = stream(integers(r.INTEGER | 1 << 9, 0) + attributes(dim=integers(r.INTEGER, 2, 0, 10_000_000)))
    tracemalloc.start()
    with pytest.raises(ReadError) as error:
        asked(data, Read("facts", 1))
    peak = tracemalloc.get_traced_memory()[1]
    tracemalloc.stop()
    assert error.value.code == "too-large"
    assert peak < 1 << 20


def test_a_summary_with_very_long_paths() -> None:
    inner = integers(r.NOTHING)
    for _ in range(50):
        inner = integers(r.LIST | 1 << 9, 1) + inner + attributes(names=text("n" * 200_000))
    file = RFile(Held(stream(inner)))
    tracemalloc.start()
    with pytest.raises(ReadError) as error:
        tables.summary(file)
    peak = tracemalloc.get_traced_memory()[1]
    tracemalloc.stop()
    assert error.value.code == "too-large"
    assert peak < 20 << 20
