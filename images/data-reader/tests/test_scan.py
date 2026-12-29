"""The questions about the rows of a table. Each format gives the answer of one Python loop over the same rows."""

import gzip
import io
import json
import math
import statistics
from collections import defaultdict
from collections.abc import Callable
from pathlib import Path
from typing import Any

import duckdb
import openpyxl
import pytest
from fsspec.implementations.memory import MemoryFileSystem

from data_reader.errors import ReadError
from data_reader.report import Report
from data_reader.request import Read
from data_reader.scan import Scan
from data_reader.table_cell import MISSING, number_of
from data_reader.tables import Loaded
from data_reader.warm import Held
from tests.client import Answer, Reader
from tests.host import Host

NAMES = ["gene", "contrast", "cluster", "lfc", "padj"]
LINES: list[list[Any]] = [
    [f"G{at}", ["drug", "Vehicle", None][at % 3], at % 4, round(math.sin(at) * 4, 3), None if at % 7 == 0 else (at % 50) / 50]
    for at in range(400)
]
ODD = json.loads((Path(__file__).parent / "fixtures" / "odd-cells.json").read_text())


def text_of(delimiter: str) -> bytes:
    return "\n".join(delimiter.join("NA" if cell is None else str(cell) for cell in line) for line in [NAMES, *LINES]).encode()


def parquet(select: str, *values: Any) -> bytes:
    folder = MemoryFileSystem()
    with duckdb.connect() as engine:
        engine.register_filesystem(folder)
        engine.execute(f"COPY ({select}) TO 'memory://a.parquet' (FORMAT parquet)", values)
    made: bytes = folder.cat_file("/a.parquet")
    return made


def lines_in_parquet() -> bytes:
    kinds = {"gene": "VARCHAR", "contrast": "VARCHAR", "cluster": "BIGINT", "lfc": "DOUBLE", "padj": "DOUBLE"}
    return parquet(
        f"SELECT unnest(?::STRUCT({', '.join(f'{a} {b}' for a, b in kinds.items())})[], recursive := true)",
        [dict(zip(NAMES, one, strict=True)) for one in LINES],
    )


def workbook() -> bytes:
    book, out = openpyxl.Workbook(), io.BytesIO()
    sheet = book.active
    assert sheet
    sheet.title = "results"
    for line in [NAMES, *LINES]:
        sheet.append(line)
    book.save(out)
    return out.getvalue()


FILES: dict[str, tuple[str, Callable[[], bytes]]] = {
    "lines.csv": ("", lambda: text_of(",")),
    "lines.tsv": ("", lambda: text_of("\t")),
    "lines.txt.gz": ("", lambda: gzip.compress(text_of("\t"))),
    "lines.maf": ("", lambda: b"#version 2.4\n" + text_of("\t")),
    "lines.maf.gz": ("", lambda: gzip.compress(b"#version 2.4\n\n" + text_of("\t"))),
    "lines.parquet": ("", lines_in_parquet),
    "lines.xlsx": ("results", workbook),
}


def grant(host: Host, name: str, data: bytes) -> str:
    (host.folder / name).write_bytes(data)
    return host.grant(name)


def ask(reader: Reader, granted: str, by: str | None = None, measures: Any = (), filters: Any = (), table: str | None = "") -> Answer:
    return reader.read(granted, "aggregate", table=table, by=by, measures=[*measures], filters=[*filters], part=0)


def side(name: str, low: float, high: float) -> dict[str, Any]:
    return {"column": name, "from": low, "to": high}


def axis(name: str, log: bool = False, zero: float | None = None) -> dict[str, Any]:
    return {"column": name, "log": log, "zero": zero}


Line = dict[str, Any]
FILTERS: dict[str, tuple[dict[str, Any], Callable[[Line], bool]]] = {
    "number": (
        {"kind": "number", "column": "padj", "test": "lessThan", "value": 0.05},
        lambda a: a["padj"] is not None and a["padj"] < 0.05,
    ),
    "not this number, and a missing one never passes": (
        {"kind": "number", "column": "padj", "test": "notEqual", "value": 0.5},
        lambda a: a["padj"] is not None and a["padj"] != 0.5,
    ),
    "size of an effect": ({"kind": "number", "column": "lfc", "test": "absGreaterThan", "value": 2}, lambda a: abs(a["lfc"]) > 2),
    "range": ({"kind": "range", "column": "lfc", "from": -1, "to": 1, "exclude": False}, lambda a: -1 <= a["lfc"] <= 1),
    "outside of a range, thus also a missing one": (
        {"kind": "range", "column": "padj", "from": 0, "to": 0.5, "exclude": True},
        lambda a: a["padj"] is None or a["padj"] > 0.5,
    ),
    "range in one group": (
        {"kind": "range", "column": "lfc", "from": 0, "to": 9, "group": {"column": "contrast", "value": "drug"}, "exclude": True},
        lambda a: not (a["lfc"] >= 0 and a["contrast"] == "drug"),
    ),
    "range in the rows with no group": (
        {"kind": "range", "column": "lfc", "from": 0, "to": 9, "group": {"column": "contrast", "value": None}, "exclude": False},
        lambda a: a["lfc"] >= 0 and a["contrast"] is None,
    ),
    "range in one cluster": (
        {"kind": "range", "column": "lfc", "from": 0, "to": 9, "group": {"column": "cluster", "value": "3"}, "exclude": False},
        lambda a: a["lfc"] >= 0 and a["cluster"] == 3,
    ),
    "text": ({"kind": "text", "column": "contrast", "test": "startsWith", "value": "VEH"}, lambda a: a["contrast"] == "Vehicle"),
    "not in a text": (
        {"kind": "text", "column": "contrast", "test": "notContains", "value": "drug"},
        lambda a: a["contrast"] == "Vehicle",
    ),
    "set": ({"kind": "set", "column": "gene", "values": ["G1", "G30", "g2"], "exclude": False}, lambda a: a["gene"] in ("G1", "G30")),
    "set of numbers": (
        {"kind": "set", "column": "cluster", "values": ["1", "2.0", "x"], "exclude": True},
        lambda a: a["cluster"] in (0, 3),
    ),
    "blank": ({"kind": "blank", "column": "contrast", "exclude": False}, lambda a: a["contrast"] is None),
    "not blank": ({"kind": "blank", "column": "padj", "exclude": True}, lambda a: a["padj"] is not None),
    "box": (
        {"kind": "region", "region": {"kind": "box", "x": side("lfc", 0, 3), "y": side("padj", 0, 0.5)}, "exclude": False},
        lambda a: a["padj"] is not None and 0 <= a["lfc"] <= 3 and a["padj"] <= 0.5,
    ),
    "outside of a lasso": (
        {
            "kind": "region",
            "region": {"kind": "lasso", "x": axis("lfc"), "y": axis("padj"), "corners": [[-5, -1], [5, -1], [-5, 1.01]]},
            "exclude": True,
        },
        lambda a: a["padj"] is None or (a["lfc"] + 5) / 10 + (a["padj"] + 1) / 2.01 >= 1,
    ),
    "lasso on a logarithm, where 0 has a place": (
        {
            "kind": "region",
            "region": {
                "kind": "lasso",
                "x": axis("lfc"),
                "y": axis("padj", True, 0.001),
                "corners": [[-9, 1e-4], [9, 1e-4], [9, 0.03], [-9, 0.03]],
            },
            "exclude": False,
        },
        lambda a: a["padj"] is not None and a["padj"] < 0.03,
    ),
}


def expected(by: str | None, measures: list[str], passes: Callable[[Line], bool]) -> dict[str | None, Any]:
    groups: dict[Any, list[Line]] = defaultdict(list)
    for line in (dict(zip(NAMES, one, strict=True)) for one in LINES):
        if passes(line):
            groups[None if by is None or line[by] is None else str(line[by])].append(line)
    out = {}
    for name, lines in groups.items():
        numbers = [[line[one] for line in lines if line[one] is not None] for one in measures]
        out[name] = [
            len(lines),
            *(
                (
                    len(one),
                    pytest.approx(sum(one)),
                    sum(x > 0 for x in one),
                    one and [min(one), pytest.approx(statistics.median(one)), max(one)],
                )
                for one in numbers
            ),
        ]
    return out


def told(answer: Answer) -> dict[str | None, Any]:
    assert answer.status == 200, answer.json
    return {
        group["name"]: [
            group["count"],
            *((one["count"], one["sum"], one["above"], [*one["spread"].values()] if one["spread"] else []) for one in group["measures"]),
        ]
        for group in answer.json["groups"]
    }


@pytest.mark.parametrize("name", FILES)
def test_each_question_has_the_answer_of_a_loop(reader: Reader, host: Host, name: str) -> None:
    table, made = FILES[name]
    granted = grant(host, name, made())
    for by in (None, "contrast", "cluster"):
        assert told(ask(reader, granted, by, ["lfc", "padj"], table=table)) == expected(by, ["lfc", "padj"], lambda _: True), by
    for about, (one, passes) in FILTERS.items():
        answer = ask(reader, granted, "contrast", ["lfc"], [one], table)
        wanted = expected("contrast", ["lfc"], passes)
        assert 0 < sum(count for count, *_ in wanted.values()) < len(LINES), about
        assert told(answer) == wanted, about
        assert (answer.json["rows"], answer.json["matching"], answer.json["parts"]) == (
            len(LINES),
            sum(count for count, *_ in wanted.values()),
            1,
        )
    both = [FILTERS["range"][0], FILTERS["not blank"][0]]
    assert told(ask(reader, granted, None, filters=both, table=table)) == expected(
        None, [], lambda a: FILTERS["range"][1](a) and FILTERS["not blank"][1](a)
    )
    assert (
        told(ask(reader, granted, None, filters=[{"kind": "set", "column": "gene", "values": ["x"], "exclude": False}], table=table)) == {}
    )


@pytest.mark.parametrize("name", FILES)
def test_the_facts_of_each_format(reader: Reader, host: Host, name: str) -> None:
    table, made = FILES[name]
    kinds = ["text", "text", "integer", "number", "number"]
    assert reader.read(grant(host, name, made()), "facts").json == {
        "viewer": "table",
        "tables": [{"name": table, "rows": 400, "columns": [{"name": a, "kind": b} for a, b in zip(NAMES, kinds, strict=True)]}],
    }


@pytest.mark.parametrize("name", FILES)
def test_a_question_that_does_not_fit_the_table(reader: Reader, host: Host, name: str) -> None:
    table, made = FILES[name]
    granted = grant(host, name, made())
    on_a_map = {"kind": "region", "map": "a", "region": {"kind": "box", "x": [0, 1], "y": [0, 1]}}
    asks: list[tuple[dict[str, Any], tuple[int, str]]] = [
        ({"by": "lfc"}, (400, "bad_request")),
        ({"measures": ["gene"]}, (400, "bad_request")),
        ({"filters": [{"kind": "text", "column": "lfc", "test": "contains", "value": "1"}]}, (400, "bad_request")),
        ({"filters": [{"kind": "number", "column": "gene", "test": "equals", "value": 1}]}, (400, "bad_request")),
        ({"by": "no such"}, (404, "not_found")),
        ({"filters": [{"kind": "blank", "column": 'c0") --', "exclude": False}]}, (404, "not_found")),
        ({"filters": [{**on_a_map, "exclude": False}]}, (404, "not_found")),
        ({"table": "no such"}, (404, "not_found")),
        ({"table": None}, (404, "not_found")),
    ]
    for asked, refusal in asks:
        assert ask(reader, granted, **{"table": table, **asked}).refusal == refusal, asked


def test_the_number_of_a_text_is_the_one_of_the_page() -> None:
    for one in ODD:
        found = "missing" if one["text"] in MISSING else "text" if number_of(one["text"]) is None else "number"
        assert found == one["kind"], one
        if found == "number":
            assert number_of(one["text"]) == float(one["value"]), one


def test_each_odd_cell_of_a_text_file(reader: Reader, host: Host) -> None:
    """Each text has its own column, with a number beside it. Thus the kind of the column tells what the text is."""
    names = [f"c{at}" for at in range(len(ODD))]
    quoted = ['"' + one["text"].replace('"', '""') + '"' for one in ODD]
    granted = grant(host, "odd.csv", "\r\n".join(",".join(line) for line in (names, quoted, ["1"] * len(ODD))).encode())
    [table] = reader.read(granted, "facts").json["tables"]
    assert [one["kind"] == "text" for one in table["columns"]] == [one["kind"] == "text" for one in ODD], table
    numbers = [name for name, one in zip(names, ODD, strict=True) if one["kind"] == "number" and math.isfinite(float(one["value"]))]
    for at in range(0, len(numbers), 50):
        [group] = ask(reader, granted, None, numbers[at : at + 50]).json["groups"]
        for name, measure in zip(numbers[at : at + 50], group["measures"], strict=True):
            value = float(ODD[int(name[1:])]["value"])
            assert measure["count"] == 2 and measure["spread"] == {"min": min(value, 1), "median": (value + 1) / 2, "max": max(value, 1)}, (
                ODD[int(name[1:])]
            )


def test_a_text_after_many_numbers(reader: Reader, host: Host) -> None:
    """The facts look only at the start, and an answer about numbers would leave the text out."""
    lines = "\n".join(["a,n", *("x,1" for _ in range(1_100_000)), "y,low"])
    granted = grant(host, "late.csv", lines.encode())
    [table] = reader.read(granted, "facts").json["tables"]
    assert table["columns"][1]["kind"] == "integer"
    assert ask(reader, granted, "a", ["n"]).refusal == (400, "bad_request")
    assert told(ask(reader, granted, "n")) == {"1": [1_100_000], "low": [1]}


def test_a_table_with_a_column_for_each_gene(reader: Reader, host: Host) -> None:
    genes = [f"GENE{at}" for at in range(20_000)]
    lines = [",".join(["sample", *genes]), *(",".join([f"S{at}", *["1.5"] * len(genes)]) for at in range(60))]
    granted = grant(host, "wide.csv", "\n".join(lines).encode())
    [table] = reader.read(granted, "facts").json["tables"]
    assert (table["rows"], len(table["columns"]), table["columns"][-1]) == (60, 20_001, {"name": "GENE19999", "kind": "number"})
    assert told(ask(reader, granted, None, ["GENE7"])) == {None: [60, (60, 90, 60, [1.5, 1.5, 1.5])]}


def test_the_types_of_a_parquet_file(reader: Reader, host: Host) -> None:
    data = parquet(
        "SELECT i::TINYINT AS small, 9007199254740993 + i AS id, (i / 4)::FLOAT AS half, i::DECIMAL(5, 2) AS price, i = 0 AS flag, "
        "DATE '2026-01-31' + i::INT AS day, TIMESTAMP_NS '2026-01-31 12:00:00.5' AS at, TIMESTAMPTZ '2026-01-31 12:00:00+02' AS zone, "
        "'00' || i AS code, 'NA' AS absent, 'NaN'::DOUBLE AS nan, [i::DOUBLE] AS list, NULL::ENUM('a') AS level FROM range(2) t(i)"
    )
    granted = grant(host, "types.parquet", data)
    [table] = reader.read(granted, "facts").json["tables"]
    assert {one["name"]: one["kind"] for one in table["columns"]} == {
        **{
            "small": "integer",
            "id": "integer",
            "half": "number",
            "price": "number",
            "flag": "text",
            "day": "text",
            "at": "text",
            "zone": "text",
        },
        **{"code": "text", "absent": "text", "nan": "number", "list": "text", "level": "text"},
    }
    names = {
        "small": {"0", "1"},
        "id": {"9007199254740993", "9007199254740994"},
        "flag": {"true", "false"},
        "day": {"2026-01-31T00:00:00.000Z", "2026-02-01T00:00:00.000Z"},
        "at": {"2026-01-31T12:00:00.500Z"},
        "zone": {"2026-01-31T10:00:00.000Z"},
        "code": {"000", "001"},
        **{name: {None} for name in ("absent", "nan", "list", "level")},
    }
    assert ask(reader, granted, None, ["id"]).refusal == (400, "bad_request")
    for name, groups in names.items():
        assert told(ask(reader, granted, name)).keys() == groups, name


def test_names_that_differ_by_their_case(reader: Reader, host: Host) -> None:
    # The engine writes no such file, thus the test changes the letter of one name in the finished one.
    data = parquet('SELECT 1 AS a, 2 AS "~", 3 AS "A_1", {\'x\': 5} AS inner_ones, 4 AS last').replace(b"~", b"A")
    granted = grant(host, "names.parquet", data)
    [table] = reader.read(granted, "facts").json["tables"]
    assert [one["name"] for one in table["columns"]] == ["a", "A", "A_1", "inner_ones", "last"]
    [group] = ask(reader, granted, None, ["a", "A", "A_1", "last"]).json["groups"]
    assert [one["sum"] for one in group["measures"]] == [1, 2, 3, 4]


def test_an_integer_of_forty_digits(reader: Reader, host: Host) -> None:
    granted = grant(host, "long.csv", f"a\n{-(1 << 127)}\n{10**40}\n".encode())
    assert told(ask(reader, granted, "a")).keys() == {str(-(1 << 127)), str(10**40)}


def test_numbers_that_are_not_finite(reader: Reader, host: Host) -> None:
    granted = grant(host, "odd.parquet", parquet("SELECT unnest([1, 'inf'::DOUBLE, 'nan'::DOUBLE, NULL, 3]) AS x"))
    above = {"kind": "number", "column": "x", "test": "greaterThan", "value": 2}
    [group] = ask(reader, granted, None, ["x"]).json["groups"]
    assert group == {
        "name": None,
        "count": 5,
        "measures": [{"count": 3, "sum": None, "above": 3, "spread": {"min": 1, "median": 3, "max": None}}],
    }
    assert ask(reader, granted, None, filters=[above]).json["matching"] == 2


@pytest.mark.parametrize(
    ("data", "rows"),
    [
        (b"a,b\r\n1,2\r\n\r\n3,4\r\n", 2),
        (b"\xef\xbb\xbfa,b\n1,2", 1),
        (b"a,b\n", 0),
        (b'a,"b"\n"x\n,y",2\n', 1),
    ],
)
def test_the_forms_of_a_text_file(reader: Reader, host: Host, data: bytes, rows: int) -> None:
    granted = grant(host, "form.csv", data)
    [table] = reader.read(granted, "facts").json["tables"]
    assert ([one["name"] for one in table["columns"]], table["rows"]) == (["a", "b"], rows)


# The cases of "the lines with a hash above a table" in the harness, whose rule the reader shares.
ABOVE: dict[str, tuple[str, list[str], list[list[str]]]] = {
    "a version": ("#version 2.4\ngene\tclass\nTP53\tSilent\n", ["gene", "class"], [["TP53", "Silent"]]),
    "a header with a hash": ("#chrom\tstart\nchr1\t100\n", ["#chrom", "start"], [["chr1", "100"]]),
    "a header of numpy": ("# a\tb\n1\t2\n", ["# a", "b"], [["1", "2"]]),
    "a header of numpy over one column": ("# value\n15\n", ["# value"], [["15"]]),
    "two hashes before a header": ("##a\tb\n1\t2\n", ["##a", "b"], [["1", "2"]]),
    "a comment and then a header with a hash": ("# made by hand\n#chrom\tstart\nchr1\t1\n", ["#chrom", "start"], [["chr1", "1"]]),
    "two comments of different widths": ("#a\tb\tc\n#version 2.4\ngene\tclass\nTP53\tSilent\n", ["gene", "class"], [["TP53", "Silent"]]),
    "empty lines": ("\n#version 2.4\n\ngene\tclass\nTP53\tSilent\n", ["gene", "class"], [["TP53", "Silent"]]),
    "lines of Windows after a mark of the order of the bytes": ("\ufeff#v 2\r\n\r\na\tb\r\n1\t2\r\n", ["a", "b"], [["1", "2"]]),
    "a hash in a later line": ("gene\tclass\n#1\tSilent\n", ["gene", "class"], [["#1", "Silent"]]),
    "a first row with a hash": ("#id\tx\n#1\t5\n2\t6\n", ["#id", "x"], [["#1", "5"], ["2", "6"]]),
    "only lines with a hash": ("#made\n#id\tx\n#1\t5\n", ["#id", "x"], [["#1", "5"]]),
    "one comment and no table": ("#version 2.4\n", ["#version 2.4"], []),
    "a comment with a quote inside of an entry": ('#say "x" y\ngene\tclass\nTP53\tSilent\n', ["gene", "class"], [["TP53", "Silent"]]),
    "a name with two lines": ('#v 2\r\na\t"b\nc"\r\n1\t2\r\n', ["a", "b\nc"], [["1", "2"]]),
    "a name of one space": (" \n15\n16\n", [" "], [["15"], ["16"]]),
    "names of no letter": ("\t\n1\t2\n", ["", ""], [["1", "2"]]),
}


@pytest.mark.parametrize("is_packed", [False, True])
@pytest.mark.parametrize("about", ABOVE)
def test_the_lines_with_a_hash_above_a_table(reader: Reader, host: Host, about: str, is_packed: bool) -> None:
    text, names, rows = ABOVE[about]
    granted = grant(host, "above.maf.gz", gzip.compress(text.encode())) if is_packed else grant(host, "above.maf", text.encode())
    [table] = reader.read(granted, "facts").json["tables"]
    assert ([one["name"] for one in table["columns"]], table["rows"]) == (names, len(rows))
    # Two columns with one name have no question.
    for at, name in enumerate(names if len({*names}) == len(names) else []):
        assert told(ask(reader, granted, name)).keys() == {row[at] for row in rows}


@pytest.mark.parametrize(
    "above", [b'#a\t"b\n', b'#a\t  "b\n', b'#a\t"b" c\n', b'#say\ta "b"\tc\td\te\n', b"#version 2.4\r\n", b"#" + b"x" * (4 << 20) + b"\n"]
)
def test_a_line_above_a_table_that_the_engine_cannot_skip(reader: Reader, host: Host, above: bytes) -> None:
    """The engine takes a quote or another end of a line as a part of the table, and then it gives other rows with no error."""
    for name, data in (("above.maf", above + text_of("\t")), ("above.maf.gz", gzip.compress(above + text_of("\t")))):
        granted = grant(host, name, data)
        assert reader.read(granted, "facts").refusal == (422, "unsupported")
        assert ask(reader, granted).refusal == (422, "unsupported")


def test_a_first_row_with_a_hash_and_a_quote(reader: Reader, host: Host) -> None:
    """With the grammar of the harness this line has no count of entries, and the names above it would go with it."""
    granted = grant(host, "inch.tsv", b'#id\tsize\n#1\t5" pipe\n2\t6\n')
    assert reader.read(granted, "facts").refusal == (422, "unsupported")


def test_a_number_in_quotes_after_a_space(reader: Reader, host: Host) -> None:
    """The engine takes the quotes away, thus the entries are numbers."""
    granted = grant(host, "spaces.csv", b'a,b\nx, "2"\nx, "4"\n')
    assert told(ask(reader, granted, "a", ["b"])) == {"x": [2, (2, 6, 2, [2, 3, 4])]}


def test_a_start_that_ends_inside_of_a_quoted_entry(reader: Reader, host: Host) -> None:
    long = "a,b\n" + ('x,"' + "y\n" * 50_000 + '"\n') * 50
    [table] = reader.read(grant(host, "long.csv", long.encode()), "facts").json["tables"]
    assert (table["rows"], [one["name"] for one in table["columns"]]) == (50, ["a", "b"])


def test_a_text_ignores_the_case_as_a_page_does(reader: Reader, host: Host) -> None:
    granted = grant(host, "case.csv", "name\nΟΔΟΣ\nİzmir\nABC\n".encode())
    for value, name in (("οδος", "ΟΔΟΣ"), ("i̇z", "İzmir"), ("aBc", "ABC")):
        test = {"kind": "text", "column": "name", "test": "startsWith", "value": value}
        assert told(ask(reader, granted, "name", filters=[test])) == {name: [1]}, value


def test_the_engine_opens_only_its_file(tmp_path: Path) -> None:
    """Without the lock of the decoder, thus as on a platform that refuses it."""
    (tmp_path / "other.csv").write_text("a\n1\n")
    scan = Scan(Held(b"a\n1\n"), ",", Report())
    for sql in (
        f"FROM read_csv('{tmp_path}/other.csv')",
        f"COPY (SELECT 1) TO '{tmp_path}/new.csv'",
        "INSTALL httpfs",
        "FROM read_csv('remote://other')",
    ):
        with pytest.raises(duckdb.PermissionException):
            scan._ask(sql)
    with pytest.raises(duckdb.InvalidInputException, match="locked"):
        scan._ask("SET enable_external_access = true")


def test_a_part_that_is_not_there(reader: Reader, host: Host) -> None:
    granted = grant(host, "lines.csv", text_of(","))
    assert reader.read(granted, "aggregate", table="", by=None, measures=[], filters=[], part=1).refusal == (400, "bad_request")


def test_an_empty_line_of_one_column_is_no_row(reader: Reader, host: Host) -> None:
    granted = grant(host, "one.csv", b"a\n1\n\nNA\n3\n")
    assert told(ask(reader, granted, "a")) == {None: [1], "1": [1], "3": [1]}


@pytest.mark.parametrize("data", [b"", b"a,b\n1\n", b"a,b\n1,2,3\n", b'a,b\n"1,2\n', b"a,b\n\xe9,2\n", b"\x1f\x8bno gzip"])
def test_a_text_file_that_is_broken(reader: Reader, host: Host, data: bytes) -> None:
    assert reader.read(grant(host, "broken.csv", data), "facts").refusal == (422, "unsupported")


def test_two_columns_with_one_name(reader: Reader, host: Host) -> None:
    granted = grant(host, "twice.csv", b"a,b,b\nx,1,2\n")
    assert told(ask(reader, granted, "a")) == {"x": [1]}
    assert ask(reader, granted, "b").refusal == (400, "bad_request")


@pytest.mark.parametrize("cut", [100, 2000])
def test_a_cut_parquet_file(reader: Reader, host: Host, cut: int) -> None:
    assert reader.read(grant(host, "cut.parquet", lines_in_parquet()[:cut]), "facts").refusal == (422, "unsupported")


def test_more_groups_than_an_answer_can_have(reader: Reader, host: Host) -> None:
    granted = grant(host, "many.parquet", parquet("SELECT i FROM range(100_001) t(i)"))
    assert ask(reader, granted, "i").refusal == (422, "too-large")
    # A table in memory has the same bound.
    loaded = Loaded(100_001, ["i"], lambda _: ("integer", range(100_001)))
    with pytest.raises(ReadError, match="too-large"):
        loaded.answer(Read("aggregate", 1, table="", by="i"))
    halves = [{"kind": "range", "column": "i", "from": 0, "to": last, "exclude": False} for last in (33_332, 33_333)]
    names = ["i", "j", "k"]
    three = grant(host, "three.parquet", parquet("SELECT i, i AS j, i AS k FROM range(100_001) t(i)"))
    assert [ask(reader, three, "i", names, [one]).refusal for one in halves] == [(422, "too-large")] * 2
    assert reader.lines[-1]["storage_bytes"] > 0
    assert ask(reader, granted, None).json["matching"] == 100_001


def test_a_table_has_no_rows_to_show(reader: Reader, host: Host) -> None:
    granted = grant(host, "lines.csv", text_of(","))
    assert reader.read(granted, "rows", table="", columns=[0], **{"from": 0}, count=1).refusal == (404, "not_found")
