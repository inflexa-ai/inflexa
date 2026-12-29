"""The reads of a study that R wrote, compared with the values that R printed (`tests/r/truth.tsv`)."""

import csv
import json
import lzma
import struct
from collections.abc import Callable
from pathlib import Path

import h5py
import numpy as np
import pytest

from data_reader import cells_r, r, table
from data_reader.cells import Cells
from data_reader.errors import ReadError
from data_reader.r import Part, RFile
from data_reader.report import Report
from data_reader.request import Read
from data_reader.viewers import answer_of
from data_reader.warm import Held
from tests.client import Reader, decoded
from tests.host import Host
from tests.test_cells import cell_names, groups
from tests.test_r import plain

FOLDER = Path(__file__).parent / "r"
CELLS, GENES = 120, 15
FILES = ["seurat.h5seurat", "seurat_v3.rds", "seurat_v5.rds", "sce.rds", "study.RData"]
# The names of the genes in the SingleCellExperiment object are beside their symbols.
SYMBOLS = {"sce.rds": ["SYM1"]}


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


def umap(file: str) -> str:
    return "UMAP" if file == "sce.rds" else "umap"


def test_the_facts(reader: Reader, host: Host, file: str) -> None:
    facts = reader.read(host.grant(file), "facts").json
    columns = {column["name"]: column["kind"] for column in facts.pop("columns")}
    maps = {found["name"]: found["axes"] for found in facts.pop("maps")}
    assert facts == {
        "viewer": "cells",
        "cells": CELLS,
        "matching": CELLS,
        "shown": CELLS,
        "features": GENES,
        "featureParts": 1,
        "index": "cell.names",
    }
    expected = {"cell_type": "groups", "score": "values", "n": "values", "flag": "groups", "text": "groups"}
    assert {name: columns.get(name) for name in expected} == expected
    assert maps[umap(file)] == {"x": "UMAP 1", "y": "UMAP 2"}
    reader.logged(format=Path(file).suffix[1:].lower(), layout="by_cell", cells=CELLS, result="ok")


def test_the_map(reader: Reader, host: Host, file: str) -> None:
    answer = reader.read(host.grant(file), "map", map=umap(file))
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


def test_the_names_of_the_cells(reader: Reader, host: Host, file: str) -> None:
    grant = host.grant(file)
    assert cell_names(reader, grant) == names("cell")
    assert cell_names(reader, grant, limit=2) == [names("cell")[0], names("cell")[CELLS // 2]]


def test_a_column_with_the_name_of_the_index(reader: Reader, host: Host) -> None:
    """The file has another column with this name, thus the name would find two things."""
    (host.folder / "twice.h5seurat").write_bytes((FOLDER / "seurat.h5seurat").read_bytes())
    with h5py.File(host.folder / "twice.h5seurat", "r+") as changed:
        changed["meta.data/cell.names"] = np.arange(CELLS)
    grant = host.grant("twice.h5seurat")
    facts = reader.read(grant, "facts").json
    assert facts["index"] is None
    assert {"name": "cell.names", "kind": "values"} in facts["columns"]
    np.testing.assert_array_equal(reader.read(grant, "column", column="cell.names").arrays["values"], np.arange(CELLS))


def test_the_genes(reader: Reader, host: Host, file: str) -> None:
    grant = host.grant(file)
    np.testing.assert_array_equal(reader.feature(grant, "CD3E"), numbers("first"))
    np.testing.assert_array_equal(reader.feature(grant, "GENE15"), numbers("last"))
    [shown] = SYMBOLS.get(file, ["CD3E"])
    assert reader.read(grant, "features", text="cd").json == {"names": [shown]}
    np.testing.assert_array_equal(reader.feature(grant, shown), numbers("first"))


def test_a_map_of_some_cells(reader: Reader, host: Host, file: str) -> None:
    grant = host.grant(file)
    maps = [found["name"] for found in reader.read(grant, "facts").json["maps"]]
    if file in ("seurat.h5seurat", "sce.rds"):
        # H5Seurat does not say which cells the map has, and SingleCellExperiment has no such map.
        assert maps == [umap(file)]
        return
    np.testing.assert_array_equal(reader.read(grant, "map", map="half").arrays["x"], np.array(numbers("half_1")).astype("f4"))


def opened(host: Host, name: str) -> str:
    (host.folder / name).write_bytes((FOLDER / name).read_bytes())
    return host.grant(name)


def test_an_assay_in_parts(reader: Reader, host: Host) -> None:
    grant = opened(host, "seurat_split.rds")
    facts = reader.read(grant, "facts").json
    assert (facts["featureParts"], facts["features"], facts["cells"]) == (0, GENES, CELLS)
    assert reader.read(grant, "feature", feature="CD3E", part=0).status in (404, 422)
    np.testing.assert_array_equal(reader.read(grant, "map", map="umap").arrays["x"], np.array(numbers("umap_1")).astype("f4"))
    np.testing.assert_array_equal(reader.read(grant, "column", column="score").arrays["values"], numbers("score"))


def test_an_assay_of_some_cells(reader: Reader, host: Host) -> None:
    """The active assay has each second cell, in the reverse order."""
    grant = opened(host, "seurat_some.rds")
    held = ~np.isnan(numbers("half_1"))
    for gene, name in (("CD3E", "first"), ("GENE15", "last")):
        np.testing.assert_array_equal(reader.feature(grant, gene), np.where(held, numbers(name), np.nan))
    np.testing.assert_array_equal(reader.read(grant, "column", column="score").arrays["values"], numbers("score"))


def test_an_experiment_with_no_names_of_cells(reader: Reader, host: Host) -> None:
    """Its parts have the same order, and its counts are a dense matrix of integers."""
    grant = opened(host, "sce_bare.rds")
    assert reader.read(grant, "facts").json["index"] is None
    np.testing.assert_array_equal(reader.feature(grant, "GENE15"), numbers("last_count"))
    np.testing.assert_array_equal(reader.read(grant, "map", map="UMAP").arrays["y"], np.array(numbers("umap_2")).astype("f4"))


def test_a_region_and_a_sample(reader: Reader, host: Host) -> None:
    grant = opened(host, "seurat_v5.rds")
    region = {"map": "half", "x": [-0.5, 1e9], "y": [-1e9, 1e9]}
    rows = np.flatnonzero(np.array(numbers("half_1")) >= -0.5)
    assert 10 < len(rows) < CELLS / 2
    sampled = [rows[i * len(rows) // 7] for i in range(7)]
    np.testing.assert_array_equal(reader.feature(grant, "CD3E", region=region), np.array(numbers("first"))[rows])
    np.testing.assert_array_equal(reader.feature(grant, "CD3E", region=region, limit=7), np.array(numbers("first"))[sampled])


def answer(data: bytes, read: Read) -> bytes:
    return answer_of(Held(data), "a.rds", read, Report())


def refused(data: bytes, read: Read) -> bool:
    try:
        answer(data, read)
    except ReadError as error:
        assert error.code == "unsupported"
        return True
    except (ValueError, IndexError, KeyError):
        return True  # The decoder makes `unsupported` of each other error.
    return False


NA = -(1 << 31)
GENE, MAP, COLUMN, FACTS = (
    Read("feature", CELLS, name="CD3E"),
    Read("map", CELLS, name="umap"),
    Read("column", CELLS, name="cell_type"),
    Read("facts", CELLS),
)
ASSAY = ("assays", 0, "data")
EMBEDDINGS = ("reductions", 0, "cell.embeddings")
# A path to an array of integers in the object, the place in it, and the wrong number there.
CHANGES: list[tuple[Read, tuple[str | int, ...], int, int]] = [
    *((GENE, (*ASSAY, "p"), at, value) for at in (0, 60, CELLS) for value in (NA, -1, 781, (1 << 31) - 1)),
    (GENE, (*ASSAY, "p"), 0, 1),
    (GENE, (*ASSAY, "p"), 60, 0),
    *((GENE, (*ASSAY, "i"), at, value) for at in (0, 400, 779) for value in (NA, -1, GENES, (1 << 31) - 1)),
    *((read, (*ASSAY, "Dim"), at, value) for read in (GENE, FACTS) for at in (0, 1) for value in (NA, -1, 14, 16, 119, 121, (1 << 31) - 1)),
    *((read, (*EMBEDDINGS, "dim"), at, value) for read in (MAP, FACTS) for at in (0, 1) for value in (NA, -1, 0, 1, 3, 119, 1 << 30)),
    *((COLUMN, ("meta.data", 3), at, value) for at in (0, 119) for value in (-1, 0, 4, (1 << 31) - 1)),
    *((Read("column", CELLS, name="flag"), ("meta.data", 6), at, value) for at in (0, 119) for value in (-1, 2, (1 << 31) - 1)),
]


@pytest.mark.parametrize(("read", "path", "at", "value"), CHANGES)
def test_a_wrong_number_in_the_structure_gives_no_answer(read: Read, path: tuple[str | int, ...], at: int, value: int) -> None:
    data = lzma.decompress((FOLDER / "seurat_v3.rds").read_bytes())
    assert not refused(data, read)
    part = RFile(Held(data)).top
    for step in path:
        found = part.items[step] if isinstance(step, int) and part.items else (part.attributes or {}).get(str(step))
        assert found
        part = found
    assert part.kind in (r.INTEGER, r.LOGICAL)
    place = part.at + 4 * at
    assert refused(data[:place] + struct.pack(">i", value) + data[place + 4 :], read)


def test_two_cells_with_one_name() -> None:
    """The map of half of the cells finds its cells by their names. Two equal ones have no single place."""
    data = lzma.decompress((FOLDER / "seurat_v3.rds").read_bytes())
    old = struct.pack(">i", 5) + b"cell9"
    assert data.count(old) > 2
    half = Read("map", CELLS, name="half")
    assert not refused(data, half)
    assert refused(data.replace(old, struct.pack(">i", 5) + b"cell7"), half)


def test_a_gene_that_needs_too_much_memory(monkeypatch: pytest.MonkeyPatch) -> None:
    """Only the gene is refused. The facts say it before the client asks."""
    data = lzma.decompress((FOLDER / "seurat_v5.rds").read_bytes())
    monkeypatch.setattr(r, "_LARGE", 1 << 10)
    small = answer(data, MAP)
    monkeypatch.setattr(r, "KEPT_BYTES", len(data) - 5_000)
    monkeypatch.setattr(cells_r, "KEPT_BYTES", len(data) - 5_000)
    assert answer(data, MAP) == small
    facts = json.loads(answer(data, FACTS))
    assert (facts["featureParts"], facts["features"], len(facts["maps"])) == (0, GENES, 2)
    with pytest.raises(ReadError) as error:
        answer(data, GENE)
    assert error.value.code == "too-large"


def test_a_factor_with_no_groups() -> None:
    assert table.factor(np.array([NA, NA], dtype="i4"), []).codes.tolist() == [-1, -1]


def changed_part(name: str, path: tuple[str | int, ...], change: Callable[[Part], None], read: Read) -> bytes:
    """The answer for an object after a test changed one part of its tree."""
    file = RFile(Held(plain(name)))
    part = file.top
    for step in path:
        found = part.items[step] if isinstance(step, int) and part.items else (part.attributes or {}).get(str(step))
        assert found
        part = found
    change(part)
    return Cells(cells_r.opened(file, file.top), Report()).answer(read)


def as_kind(kind: int) -> Callable[[Part], None]:
    def change(part: Part) -> None:
        # Four or eight bytes for each number: the count keeps the reads inside of the same bytes.
        part.kind = kind

    return change


@pytest.mark.parametrize(
    ("name", "path", "kind", "read"),
    [
        ("seurat_v3.rds", (*ASSAY, "x"), r.INTEGER, GENE),
        ("seurat_v3.rds", (*ASSAY, "x"), r.LOGICAL, GENE),
        ("seurat_v3.rds", (*ASSAY, "Dim"), r.LOGICAL, GENE),
        ("seurat_v3.rds", (*EMBEDDINGS, "dim"), r.LOGICAL, MAP),
        ("seurat_v5.rds", ("assays", 0, "cells"), r.INTEGER, GENE),
        ("seurat_v5.rds", ("assays", 0, "features"), r.INTEGER, GENE),
        ("sce.rds", ("colData", "nrows"), r.LOGICAL, FACTS),
    ],
)
def test_a_part_with_another_type_gives_no_answer(name: str, path: tuple[str | int, ...], kind: int, read: Read) -> None:
    changed_part(name, path, lambda _: None, read)
    with pytest.raises(ReadError) as error:
        changed_part(name, path, as_kind(kind), read)
    assert error.value.code == "unsupported"


@pytest.mark.parametrize("which", ["cells", "features"])
@pytest.mark.parametrize("value", [NA, 2, -1])
def test_a_wrong_flag_of_a_layer(which: str, value: int) -> None:
    data = plain("seurat_v5.rds")
    flags = (RFile(Held(data)).top.attributes or {})["assays"].items
    assert flags
    # The flags of the layer `data` are the second column.
    part = (flags[0].attributes or {})[which]
    place = part.at + 4 * (part.count // 2)
    changed = data[:place] + struct.pack(">i", value) + data[place + 4 :]
    with pytest.raises(ReadError) as error:
        answer(changed, GENE)
    assert error.value.code == "unsupported"


@pytest.mark.parametrize("name", ["seurat_scaled.rds", "seurat_dense.rds"])
def test_a_study_after_its_analysis(reader: Reader, host: Host, name: str) -> None:
    grant = opened(host, name)
    assert reader.read(grant, "facts").json["featureParts"] == 1
    np.testing.assert_array_equal(reader.feature(grant, "CD3E"), numbers("first"))
    np.testing.assert_array_equal(reader.feature(grant, "GENE15"), numbers("last"))


def test_the_scaled_numbers_take_no_place_from_a_gene(monkeypatch: pytest.MonkeyPatch) -> None:
    """The names of the layers come after their numbers. Thus a dense layer of a large object is left out before its name is known."""
    monkeypatch.setattr(r, "_LARGE", 1 << 10)
    scaled, dense, small = (plain(f"seurat_{name}.rds") for name in ("scaled", "dense", "v5"))
    kept = len(small) + 2_000
    assert len(scaled) > kept + 4_000
    for module in (r, cells_r):
        monkeypatch.setattr(module, "KEPT_BYTES", kept)
    assert json.loads(answer(scaled, FACTS))["featureParts"] == 1
    assert decoded(answer(scaled, GENE))[1]["values"].tolist() == numbers("first")
    # Here the layer that the reader needs is the dense one.
    for module in (r, cells_r):
        monkeypatch.setattr(module, "KEPT_BYTES", 45_000)
    assert json.loads(answer(dense, FACTS))["featureParts"] == 0
    with pytest.raises(ReadError) as error:
        answer(dense, GENE)
    assert error.value.code == "not_found"
    assert answer(dense, MAP) == answer(small, MAP)


def test_a_matrix_in_a_column_is_no_column_of_cells() -> None:
    def change(part: Part) -> None:
        part.attributes = {"dim": Part(r.INTEGER, sequence=(60, 1), count=2)}

    def columns(change: Callable[[Part], None]) -> list[str]:
        facts = json.loads(changed_part("seurat_v3.rds", ("meta.data", 4), change, FACTS))
        return [column["name"] for column in facts["columns"]]

    before = columns(lambda _: None)
    assert "score" in before
    assert columns(change) == [name for name in before if name != "score"]
