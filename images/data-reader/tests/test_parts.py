"""A feature in parts. The bounds are small here, because a file that needs them has some hundred MB."""

import json
from pathlib import Path

import anndata as ad
import numpy as np
import pytest
import scipy.sparse as sp

from data_reader import matrix
from data_reader.cells import Cells, _spread
from data_reader.cells_hdf5 import opened
from data_reader.errors import ReadError
from data_reader.hdf5 import Hdf5
from data_reader.report import Report
from data_reader.request import Read, Region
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
