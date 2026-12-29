"""A feature in parts. The bounds are small here, because a file that needs them has some hundred MB."""

import json
import tracemalloc
from pathlib import Path
from typing import Any

import anndata as ad
import h5py
import numpy as np
import pandas as pd
import pytest
import scipy.sparse as sp

from data_reader import aggregate, matrix
from data_reader.cells import Cells, _spread
from data_reader.cells_hdf5 import opened
from data_reader.errors import ReadError
from data_reader.hdf5 import Hdf5
from data_reader.report import Report
from data_reader.request import Filter, InRange, InRegion, InSet, NumberIs, OfColumn, Read, Region, Shape
from data_reader.warm import Held
from tests.client import decoded

CELLS = 3000


@pytest.fixture(scope="module")
def files(tmp_path_factory: pytest.TempPathFactory) -> Path:
    """The first cells have ten times as many numbers as the others."""
    random = np.random.default_rng(3)
    counts = random.poisson(0.1, (CELLS, 50)).astype("f4")
    counts[:500] = random.poisson(1, (500, 50))
    folder = tmp_path_factory.mktemp("parts")
    for name, stored in {"by_cell": sp.csr_matrix(counts), "dense": counts}.items():
        data = ad.AnnData(X=stored)
        data.obsm["X_umap"] = np.column_stack([np.arange(CELLS), random.random(CELLS)])
        data.write_h5ad(folder / f"{name}.h5ad")
        data.write_h5ad(folder / f"{name}_gzip.h5ad", compression="gzip")
    return folder


def cells(path: Path) -> Cells:
    return Cells(opened(Hdf5(Held(path.read_bytes()))), Report())


def bound(monkeypatch: pytest.MonkeyPatch, part: int) -> None:
    monkeypatch.setattr(matrix, "PART_BYTES", part)
    monkeypatch.setattr(matrix, "LARGEST_PART_BYTES", 2 * part)
    monkeypatch.setattr(matrix, "READ_BYTES", 4 * part)
    monkeypatch.setattr(matrix, "_WINDOW_BYTES", part // 3)
    monkeypatch.setattr(matrix, "_UNIT", 256)


@pytest.mark.parametrize("name", ["by_cell", "by_cell_gzip", "dense", "dense_gzip"])
@pytest.mark.parametrize("region", [None, Region("X_umap", (400, 900), (0, 1)), Region("X_umap", (0, CELLS), (0.4, 0.5))])
@pytest.mark.parametrize("limit", [CELLS, 777])
def test_the_parts_together_are_the_whole(
    monkeypatch: pytest.MonkeyPatch, files: Path, name: str, region: Region | None, limit: int
) -> None:
    data = ad.read_h5ad(files / f"{name}.h5ad")
    whole = data.X[:, 7] if name.startswith("dense") else data.X.toarray()[:, 7]
    y = data.obsm["X_umap"][:, 1].astype("f4")
    rows = np.arange(CELLS)
    if region:
        rows = np.flatnonzero((rows >= region.x[0]) & (rows <= region.x[1]) & (y >= region.y[0]) & (y <= region.y[1]))
    shown = min(len(rows), limit)
    expected = whole[rows[np.arange(shown) * len(rows) // shown]]
    counts = set()
    for part_bytes in (1 << 30, 40_000, 20_000):
        bound(monkeypatch, part_bytes)
        file = cells(files / f"{name}.h5ad")
        parts = json.loads(file.answer(Read("facts", limit, region)))["featureParts"]
        assert parts > 0
        counts.add(parts)
        answers = [decoded(file.answer(Read("feature", limit, region, "7", part))) for part in range(parts)]
        assert all(header["shown"] == shown for header, _ in answers)
        np.testing.assert_array_equal(np.concatenate([arrays["values"] for _, arrays in answers]), expected)
        with pytest.raises(ReadError) as error:
            file.answer(Read("feature", limit, region, "7", parts))
        assert error.value.code == "bad_request"
    assert 1 in counts
    assert region or name.endswith("_gzip") or max(counts) > 1


@pytest.mark.parametrize("name", ["by_cell", "by_cell_gzip", "dense", "dense_gzip"])
def test_the_parts_of_an_answer_over_groups_add_up(monkeypatch: pytest.MonkeyPatch, files: Path, name: str) -> None:
    data = ad.read_h5ad(files / f"{name}.h5ad")
    numbers = data.X if name.startswith("dense") else data.X.toarray()
    kept = (np.arange(CELLS) >= 100) & (np.arange(CELLS) <= 2500) & (numbers[:, 3] > 0)
    expected = [[kept.sum(), numbers[kept, gene].sum(), (numbers[kept, gene] > 0).sum()] for gene in (7, 11)]
    filters = (
        Filter(InRegion("X_umap", Shape(((100, 0), (2500, 1)), True)), False),
        Filter(OfColumn("3", NumberIs("greaterThan", 0)), False),
    )
    counts = set()
    for part_bytes in (1 << 30, 20_000):
        bound(monkeypatch, part_bytes)
        file = cells(files / f"{name}.h5ad")

        def answer(part: int, file: Cells = file) -> Any:
            return json.loads(file.answer(Read("aggregate", 1, part=part, measures=("7", "11"), filters=filters)))

        parts = answer(0)["parts"]
        counts.add(parts)
        groups = [group for part in range(parts) for group in answer(part)["groups"]]
        found = np.sum([[[one["count"], one["sum"], one["above"]] for one in group["measures"]] for group in groups], axis=0)
        np.testing.assert_array_equal(found, expected)
        assert sum(group["count"] for group in groups) == kept.sum()
        with pytest.raises(ReadError) as error:
            answer(parts)
        assert error.value.code == "bad_request"
    assert name.endswith("_gzip") or max(counts) > 1


def test_many_features_in_their_own_pieces_need_parts(monkeypatch: pytest.MonkeyPatch, files: Path, tmp_path: Path) -> None:
    """One feature fits into one read here, and five of them do not."""
    path = tmp_path / "by_feature.h5ad"
    path.write_bytes((files / "dense.h5ad").read_bytes())
    with h5py.File(path, "a") as file:
        numbers, told = file["X"][:], dict(file["X"].attrs)
        del file["X"]
        file.create_dataset("X", data=numbers, chunks=(100, 1)).attrs.update(told)
    bound(monkeypatch, 13_000)
    genes = ("1", "2", "3", "4", "5")
    study = cells(path)

    def answer(part: int, measures: tuple[str, ...]) -> Any:
        return json.loads(study.answer(Read("aggregate", 1, part=part, measures=measures)))

    assert answer(0, genes[:1])["parts"] == 1
    parts = answer(0, genes)["parts"]
    assert parts > 1
    sums = np.sum([[one["sum"] for one in answer(part, genes)["groups"][0]["measures"]] for part in range(parts)], axis=0)
    np.testing.assert_array_equal(sums, numbers[:, 1:6].sum(axis=0))


@pytest.mark.parametrize("name", ["by_cell", "dense"])
def test_two_cells_far_apart_take_the_memory_of_two_cells(files: Path, name: str) -> None:
    study = cells(files / f"{name}.h5ad")
    places = [study.place(str(gene)) for gene in range(50)]
    numbers = ad.read_h5ad(files / f"{name}.h5ad").to_df().to_numpy()
    study.features(places, np.array([0]))
    tracemalloc.start()
    found = study.features(places, np.array([0, CELLS - 1]))
    peak = tracemalloc.get_traced_memory()[1]
    tracemalloc.stop()
    np.testing.assert_array_equal(np.stack(found, axis=1), numbers[[0, CELLS - 1]])
    assert peak < 50 * CELLS * 4 / 2


def test_the_cells_come_in_the_order_of_the_question(files: Path) -> None:
    for name in ("by_cell", "dense"):
        study = cells(files / f"{name}.h5ad")
        rows = np.array([2000, 3, 3, 1500])
        numbers = ad.read_h5ad(files / f"{name}.h5ad").to_df().to_numpy()
        np.testing.assert_array_equal(study.features([study.place("7")], rows)[0], numbers[rows, 7])


def test_the_names_of_empty_groups_cost_nothing(tmp_path: Path) -> None:
    data = ad.AnnData(X=np.ones((4, 50), dtype="f4"))
    names = [f"group {i}" for i in range(200_000)]
    data.obs["group"] = pd.Categorical([names[7], names[9], None, names[9]], categories=names)
    data.write_h5ad(tmp_path / "names.h5ad")
    study = cells(tmp_path / "names.h5ad")
    tracemalloc.start()
    answer = json.loads(study.answer(Read("aggregate", 1, by="group", measures=tuple(str(gene) for gene in range(50)))))
    peak = tracemalloc.get_traced_memory()[1]
    tracemalloc.stop()
    assert [(group["name"], group["count"]) for group in answer["groups"]] == [(None, 1), ("group 7", 1), ("group 9", 2)]
    assert peak < 80_000_000


def test_a_number_is_compared_as_the_page_compares_it(tmp_path: Path) -> None:
    """The page widens a stored 0.1 of 32 bits to 0.10000000149. Thus it is above 0.1, and not equal to it."""
    data = ad.AnnData(X=np.full((3, 1), 0.1, dtype="f4"))
    data.obs["score"] = np.full(3, 0.1, dtype="f4")
    data.write_h5ad(tmp_path / "narrow.h5ad")
    study = cells(tmp_path / "narrow.h5ad")

    def matching(name: str, condition: InSet | InRange | NumberIs) -> int:
        answer = json.loads(study.answer(Read("aggregate", 1, filters=(Filter(OfColumn(name, condition), False),))))
        return int(answer["matching"])

    for name in ("score", "0"):
        assert matching(name, NumberIs("equals", 0.1)) == 0
        assert matching(name, NumberIs("greaterThan", 0.1)) == 3
        assert matching(name, InRange(0, 0.1)) == 0
        assert matching(name, InSet(("0.1",))) == 0


def test_many_features_of_many_cells_need_parts(monkeypatch: pytest.MonkeyPatch, files: Path) -> None:
    monkeypatch.setattr(aggregate, "MEASURED_NUMBERS", CELLS)
    file = cells(files / "by_cell.h5ad")
    assert json.loads(file.answer(Read("aggregate", 1, measures=("1", "2", "3"))))["parts"] == 3
    with pytest.raises(ReadError) as error:
        file.answer(Read("aggregate", 1, measures=tuple(str(gene) for gene in range(17))))
    assert (error.value.code, error.value.reason) == ("too-large", "address_space")


@pytest.mark.parametrize("name", ["by_cell", "dense"])
def test_a_matrix_that_is_too_large(monkeypatch: pytest.MonkeyPatch, files: Path, name: str) -> None:
    bound(monkeypatch, 500)
    file = cells(files / f"{name}.h5ad")
    assert json.loads(file.answer(Read("facts", CELLS)))["featureParts"] == 0
    with pytest.raises(ReadError) as error:
        file.answer(Read("feature", CELLS, None, "7", 0))
    assert (error.value.code, error.value.reason) == ("too-large", "source_bytes")
    assert error.value.needed and error.value.needed > 100_000
    header, _ = decoded(file.answer(Read("map", CELLS, None, "X_umap")))
    assert header["shown"] == CELLS


@pytest.mark.parametrize("count", [0, 1, 499_999, 500_000, 500_001, 700_001, 1 << 32, 1 << 44, (1 << 45) + 7, 1 << 62, (1 << 63) - 1])
@pytest.mark.parametrize("limit", [1, 3, 500_000])
def test_the_sample_is_exact_for_each_declared_count(count: int, limit: int) -> None:
    """A small file can declare any count of cells, thus the formula of the contract must not overflow."""
    shown = min(count, limit)
    assert _spread(count, limit).tolist() == [i * count // shown for i in range(shown)]
