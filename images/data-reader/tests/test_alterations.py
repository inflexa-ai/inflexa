"""The altered samples of the genes of a table, compared with one Python loop over the same rows."""

import csv
import gzip
import json
import random
from collections import Counter
from pathlib import Path
from typing import Any

import pytest

from data_reader.table_cell import MISSING, SPACES
from tests.client import Answer, Reader
from tests.host import Host
from tests.test_scan import grant, parquet, workbook

FIXTURES = Path(__file__).parent / "fixtures"
MAF = (FIXTURES / "tcga-laml.maf").read_text()
ROLES = {"sample": "Tumor_Sample_Barcode", "gene": "Hugo_Symbol", "value": "Variant_Classification"}
Row = dict[str, str | None]


def rows_of(text: str) -> list[Row]:
    return [
        {name: None if cell in MISSING else cell for name, cell in row.items()} for row in csv.DictReader(text.splitlines(), delimiter="\t")
    ]


def text_of(rows: list[Row]) -> bytes:
    return "\n".join(
        "\t".join(cells) for cells in [[*rows[0]], *(["NA" if one is None else one for one in row.values()] for row in rows)]
    ).encode()


def in_parquet(rows: list[Row]) -> bytes:
    kinds = ", ".join(f'"{name}" VARCHAR' for name in rows[0])
    return parquet(f"SELECT unnest(?::STRUCT({kinds})[], recursive := true)", rows)


def ask(reader: Reader, granted: str, **asked: Any) -> Answer:
    return reader.read(granted, "alterations", **{"table": "", **ROLES, "tracks": [], "genes": None, "most": 30, "filters": [], **asked})


def counted(
    rows: list[Row], every: int, sample: str, gene: str, value: str, tracks: Any = (), genes: list[str] | None = None, most: int = 30
) -> dict[str, Any]:
    """The answer, from the contract alone."""
    seen = [(row[sample], row[gene], (row[value] or "").strip(SPACES), row) for row in rows]
    altered = [(one, name, word) for one, name, word, _ in seen if word]
    samples, classes, all_genes = (
        list(dict.fromkeys(found)) for found in ([a[0] for a in seen], [a[2] for a in altered], [a[1] for a in seen])
    )
    of_gene = {name: len({one for one, other, _ in altered if other == name}) for name in all_genes}
    ranked = sorted(all_genes, key=lambda name: (-of_gene[name], name is None, name or ""))
    drawn: list[Any] = ranked[:most] if genes is None else genes
    cells = {(drawn.index(name), samples.index(one), classes.index(word)) for one, name, word in altered if name in drawn}
    pairs = sorted({cell[:2] for cell in cells})
    values = [{row[sample]: word for *_, row in seen if (word := (row[track] or "").strip(SPACES))} for track in tracks]
    return {
        "rows": every,
        "matching": len(rows),
        "geneCount": len(all_genes),
        "genes": [{"name": name, "samples": of_gene.get(name, 0)} for name in drawn],
        "samples": samples,
        "classes": classes,
        "cells": [[*pair, *sorted(cell[2] for cell in cells if cell[:2] == pair)] for pair in pairs],
        "counts": [[*at, count] for at, count in sorted(Counter((samples.index(a), classes.index(c)) for a, _, c in altered).items())],
        "tracks": [[found.get(one) for one in samples] for found in values],
    }


def odd_rows() -> list[Row]:
    """Rows with each kind of a missing entry, with spaces around a class, and with many genes that have the same count of samples."""
    draw = random.Random(7)
    words = ["Silent", " Silent", "Splice\u00a0", "Missense", "  ", None, None]
    rows: list[Row] = [
        {
            "sample": draw.choice([*(f"S{at}" for at in range(40)), None]),
            "gene": draw.choice([*(f"G{at}" for at in range(80)), "Žeta", "gé", None]),
            "class": draw.choice(words),
        }
        for _ in range(900)
    ]
    # A sample can have its value in some of its rows only.
    return [{**row, "sex": draw.choice([None, " F"]) if row["sample"] in ("S1", "S2") else "M"} for row in rows]


ODD = odd_rows()
ODD_ROLES = {"sample": "sample", "gene": "gene", "value": "class"}


def test_the_fixture_that_the_harness_reads_too(reader: Reader, host: Host) -> None:
    for one in json.loads((FIXTURES / "alterations.json").read_text()):
        text, asked = one["text"] or MAF, one["read"]
        rows = rows_of(text)
        files = {
            "one.maf": text.encode(),
            "one.maf.gz": gzip.compress(b"#version 2.4\n" + text.encode()),
            "one.parquet": in_parquet(rows),
        }
        assert one["answer"] == counted(rows, len(rows), **{name: asked[name] for name in (*ROLES, "tracks", "genes", "most")})
        for name, data in files.items():
            answer = reader.read(grant(host, name, data), **asked)
            assert (answer.status, answer.json) == (200, one["answer"]), name


@pytest.mark.parametrize("name", ["odd.maf", "odd.parquet"])
def test_each_question_has_the_answer_of_a_loop(reader: Reader, host: Host, name: str) -> None:
    granted = grant(host, name, text_of(ODD) if name.endswith(".maf") else in_parquet(ODD))
    genes = ["G7", "no such gene", "Žeta", "G2"]
    roles: dict[str, Any] = ODD_ROLES
    questions: list[dict[str, Any]] = [{}, {"most": 1}, {"most": 60}, {"genes": genes}, {"tracks": ["sex"]}]
    for asked in questions:
        assert ask(reader, granted, **roles, **asked).json == counted(ODD, len(ODD), **roles, **asked), asked
    kept = {"kind": "set", "column": "gene", "values": ["G1", "G2", "G3"], "exclude": True}
    men = {"kind": "text", "column": "sex", "test": "equals", "value": "m"}
    rows = [row for row in ODD if row["gene"] not in ("G1", "G2", "G3") and row["sex"] == "M"]
    assert ask(reader, granted, **roles, filters=[kept, men]).json == counted(rows, len(ODD), **roles)


def test_a_filter_that_keeps_no_row(reader: Reader, host: Host) -> None:
    granted = grant(host, "laml.maf", MAF.encode())
    nobody = {"kind": "set", "column": "Hugo_Symbol", "values": ["x"], "exclude": False}
    assert ask(reader, granted, filters=[nobody], genes=["TP53"], tracks=["Center"]).json == {
        **{"rows": 234, "matching": 0, "geneCount": 0, "genes": [{"name": "TP53", "samples": 0}]},
        **{"samples": [], "classes": [], "cells": [], "counts": [], "tracks": [[]]},
    }


def test_names_that_are_numbers(reader: Reader, host: Host) -> None:
    """A page has `1.0` and `1` as one number."""
    data = {
        "ids.maf": b"s\tg\tc\tage\n1\t1050\tx\t45.5\n1.0\t1050\ty\t45.50\n2\t7157\tx\t60\n",
        "ids.parquet": parquet(
            "SELECT unnest([1, 1, 2])::DOUBLE AS s, unnest([1050, 1050, 7157]) AS g, "
            "unnest(['x', 'y', 'x']) AS c, unnest([45.5, 45.5, 60]) AS age"
        ),
    }
    for name, one in data.items():
        answer = ask(reader, grant(host, name, one), sample="s", gene="g", value="c", tracks=["age"], genes=["7157", "1050"])
        assert answer.json == {
            **{"rows": 3, "matching": 3, "geneCount": 2, "genes": [{"name": "7157", "samples": 1}, {"name": "1050", "samples": 1}]},
            **{"samples": ["1", "2"], "classes": ["x", "y"], "cells": [[0, 1, 0], [1, 0, 0, 1]]},
            **{"counts": [[0, 0, 1], [0, 1, 1], [1, 0, 1]], "tracks": [["45.5", "60"]]},
        }, name


def test_a_track_with_two_values_for_one_sample(reader: Reader, host: Host) -> None:
    granted = grant(host, "two.maf", b"s\tg\tc\tsex\nA\tTP53\tx\tM\nA\tKIT\tx\t\nA\tKIT\tx\tF\n")
    asked = {"sample": "s", "gene": "g", "value": "c", "tracks": ["sex"]}
    assert ask(reader, granted, **asked).refusal == (400, "bad_request")
    men = {"kind": "set", "column": "sex", "values": ["F"], "exclude": True}
    assert ask(reader, granted, **asked, filters=[men]).json["tracks"] == [["M"]]


def many(count: int, line: str) -> bytes:
    return ("s\tg\tc\n" + "".join(line.format(at) for at in range(count))).encode()


@pytest.mark.parametrize(
    ("name", "most", "line"),
    [
        ("classes", 50, "A\tTP53\tclass {}\n"),
        ("samples", 100_000, "S{}\tTP53\t\n"),
    ],
)
def test_the_most_classes_and_samples(reader: Reader, host: Host, name: str, most: int, line: str) -> None:
    asked = {"sample": "s", "gene": "g", "value": "c"}
    assert len(ask(reader, grant(host, "most.maf", many(most, line)), **asked).json[name]) == most
    assert ask(reader, grant(host, "more.maf", many(most + 1, line)), **asked).refusal == (422, "too-large")


def test_many_classes_in_each_cell(reader: Reader, host: Host) -> None:
    """The answer has 720,000 classes of cells, and it is still below the bound."""
    lines = (f"{sample}\tG{gene}\t{word}\n" for sample in range(400) for gene in range(60) for word in range(30))
    answer = ask(reader, grant(host, "deep.maf", ("s\tg\tc\n" + "".join(lines)).encode()), sample="s", gene="g", value="c", most=60)
    assert answer.status == 200
    assert (len(answer.json["cells"]), answer.json["cells"][-1]) == (24_000, [59, 399, *range(30)])


@pytest.mark.parametrize("line", ["S{}" + "x" * 60 + "\tTP53\t\n", "S{}\tTP53\tx\n" * 2 + "S{}\tKIT\ty\nS{}\tTET2\tz\nS{}\tNPM1\tz\n"])
def test_an_answer_above_the_bound(reader: Reader, host: Host, line: str) -> None:
    data = ("s\tg\tc\n" + "".join(line.replace("{}", str(at)) for at in range(99_000))).encode()
    assert ask(reader, grant(host, "large.maf", data), sample="s", gene="g", value="c").refusal == (422, "too-large")


def test_a_question_that_is_refused(reader: Reader, host: Host, files: Path) -> None:
    granted = grant(host, "laml.maf", MAF.encode())
    names = [f"G{at}" for at in range(61)]
    assert ask(reader, granted, genes=names[:60], most=60, tracks=["Center"] * 4).status == 200
    refused: list[tuple[dict[str, Any], tuple[int, str]]] = [
        ({"genes": []}, (400, "bad_request")),
        ({"genes": names}, (400, "bad_request")),
        ({"genes": ["TP53", "TP53"]}, (400, "bad_request")),
        ({"genes": [""]}, (400, "bad_request")),
        ({"most": 0}, (400, "bad_request")),
        ({"most": 61}, (400, "bad_request")),
        ({"tracks": ["Center"] * 5}, (400, "bad_request")),
        ({"part": 0}, (400, "bad_request")),
        ({"table": None}, (400, "bad_request")),
        ({"filters": [{"kind": "text", "column": "Start_Position", "test": "contains", "value": "1"}]}, (400, "bad_request")),
        ({"gene": "no such"}, (404, "not_found")),
        ({"tracks": ['c0") --']}, (404, "not_found")),
        ({"table": "no such"}, (404, "not_found")),
    ]
    for asked, refusal in refused:
        assert ask(reader, granted, **asked).refusal == refusal, asked
    assert ask(reader, grant(host, "twice.maf", b"g\tg\ts\nx\ty\tz\n"), sample="s", gene="g", value="g").refusal == (400, "bad_request")


def test_a_file_with_other_tables(reader: Reader, host: Host) -> None:
    asked = {"sample": "gene", "gene": "gene", "value": "contrast"}
    for name, granted in (("results", grant(host, "lines.xlsx", workbook())), ("", host.grant("by_cell.h5ad"))):
        assert ask(reader, granted, table=name, **asked).refusal == (404, "not_found"), name
