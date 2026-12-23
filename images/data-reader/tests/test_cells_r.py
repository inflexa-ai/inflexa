"""The reads of a study that R wrote, compared with the values that R printed (`tests/r/truth.tsv`)."""

import csv
from pathlib import Path

import numpy as np
import pytest

from tests.client import Reader
from tests.host import Host
from tests.test_cells import groups

FOLDER = Path(__file__).parent / "r"
CELLS, GENES = 120, 15
FILES = ["seurat.h5seurat"]


def truth() -> dict[str, list[str]]:
    with (FOLDER / "truth.tsv").open(encoding="utf-8", newline="") as file:
        rows = list(csv.DictReader(file, delimiter="\t", quoting=csv.QUOTE_NONE))
    return {name: [row[name] for row in rows] for name in rows[0]}


TRUTH = truth()


def numbers(name: str) -> list[float]:
    return [np.nan if text == "NA" else float(text) for text in TRUTH[name]]


def names(name: str) -> list[str | None]:
    return [None if text == "NA" else text for text in TRUTH[name]]


@pytest.fixture(scope="module", params=FILES)
def file(request: pytest.FixtureRequest, host: Host) -> str:
    name = str(request.param)
    (host.folder / name).write_bytes((FOLDER / name).read_bytes())
    return name


def test_the_facts(reader: Reader, host: Host, file: str) -> None:
    at = len(reader.lines)
    facts = reader.read(host.grant(file), "facts").json
    columns = {column["name"]: column["kind"] for column in facts.pop("columns")}
    maps = {found["name"]: found["axes"] for found in facts.pop("maps")}
    assert facts == {"viewer": "cells", "cells": CELLS, "matching": CELLS, "shown": CELLS, "features": GENES, "featureParts": 1}
    expected = {"cell_type": "groups", "score": "values", "n": "values", "flag": "groups", "text": "groups"}
    assert {name: columns.get(name) for name in expected} == expected
    assert maps["umap"] == {"x": "UMAP 1", "y": "UMAP 2"}
    line = reader.line(at)
    assert (line["format"], line["layout"], line["cells"]) == (Path(file).suffix[1:].lower(), "by_cell", CELLS)


def test_the_map(reader: Reader, host: Host, file: str) -> None:
    answer = reader.read(host.grant(file), "map", map="umap")
    for axis in ("x", "y"):
        np.testing.assert_array_equal(answer.arrays[axis], np.array(numbers(f"umap_{1 if axis == 'x' else 2}")).astype("f4"))


def test_the_columns(reader: Reader, host: Host, file: str) -> None:
    grant = host.grant(file)
    for name in ("score", "n"):
        np.testing.assert_array_equal(reader.read(grant, "column", column=name).arrays["values"], numbers(name))
    assert groups(reader, grant, "cell_type") == names("type")
    assert groups(reader, grant, "flag") == [value and value.capitalize() for value in names("flag")]
    # H5Seurat has no missing text. SeuratDisk writes the letters.
    missing = "NA" if file.endswith(".h5seurat") else None
    assert groups(reader, grant, "text") == [value or missing for value in names("text")]


def test_the_genes(reader: Reader, host: Host, file: str) -> None:
    grant = host.grant(file)
    np.testing.assert_array_equal(reader.feature(grant, "CD3E"), numbers("first"))
    np.testing.assert_array_equal(reader.feature(grant, "GENE15"), numbers("last"))
    assert reader.read(grant, "features", text="cd").json == {"names": ["CD3E"]}


def test_a_map_of_some_cells(reader: Reader, host: Host, file: str) -> None:
    grant = host.grant(file)
    maps = [found["name"] for found in reader.read(grant, "facts").json["maps"]]
    if file.endswith(".h5seurat"):
        # The file does not say which cells the map has.
        assert maps == ["umap"]
        return
    np.testing.assert_array_equal(reader.read(grant, "map", map="half").arrays["x"], np.array(numbers("half_1")).astype("f4"))
