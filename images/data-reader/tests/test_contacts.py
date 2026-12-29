"""The maps of contacts (COOL and MCOOL). `cooler` writes the files, and gives the values to compare with."""

from collections.abc import Iterator
from pathlib import Path
from typing import Any

import cooler
import h5py
import numpy as np
import pandas as pd
import pytest

from tests.client import Answer, Reader
from tests.host import Host
from tests.image_file import Array

UNSUPPORTED = (422, "unsupported")
LENGTHS = {"chr1": 1_950, "chr2": 1_000, "chrM": 90}
SIZE = 100
# 20, 10, and 1 bins.
BINS = 31


def bins(size: int = SIZE) -> pd.DataFrame:
    return cooler.util.binnify(pd.Series(LENGTHS), size)


def contacts(is_symmetric: bool = True) -> Array:
    numbers = np.random.default_rng(3).poisson(3, (BINS, BINS))
    return np.triu(numbers) + np.triu(numbers, 1).T if is_symmetric else numbers


def write(path: Path, whole: Array, is_symmetric: bool = True, table: pd.DataFrame | None = None) -> None:
    rows, columns = np.nonzero(np.triu(whole) if is_symmetric else whole)
    pixels = pd.DataFrame({"bin1_id": rows, "bin2_id": columns, "count": whole[rows, columns]})
    cooler.create_cooler(str(path), bins() if table is None else table, pixels, symmetric_upper=is_symmetric, ordered=True)


class Map:
    def __init__(self, reader: Reader, host: Host, folder: Path) -> None:
        self.reader, self.host, self.path = reader, host, folder / "map.cool"

    def read(self, x: list[Any], y: list[int], *, resolution: int = 0, balanced: bool = False) -> Answer:
        return self.reader.read(self.host.grant(self.path.name), "contacts", limit=1, resolution=resolution, x=x, y=y, balanced=balanced)

    def facts(self) -> Answer:
        return self.reader.read(self.host.grant(self.path.name), "facts", limit=1)

    def values(self, x: list[int], y: list[int], **asked: Any) -> Array:
        answer = self.read(x, y, **asked)
        assert answer.status == 200, answer.json
        assert (answer.json["columns"], answer.json["rows"]) == (x[1] - x[0], y[1] - y[0])
        return answer.arrays["values"].reshape(answer.json["rows"], answer.json["columns"])


@pytest.fixture
def chart(reader: Reader, host: Host, files: Path) -> Iterator[Map]:
    made = Map(reader, host, files)
    yield made
    made.path.unlink(missing_ok=True)


# The whole genome, the diagonal, two sequences before and after each other, and one bin.
PARTS = [([0, BINS], [0, BINS]), ([5, 15], [5, 15]), ([3, 12], [8, 25]), ([20, 30], [0, 20]), ([0, 20], [20, 31]), ([30, 31], [4, 5])]


@pytest.mark.parametrize("is_symmetric", [True, False])
def test_the_contacts_of_a_part(chart: Map, is_symmetric: bool) -> None:
    whole = contacts(is_symmetric)
    write(chart.path, whole, is_symmetric)
    before = chart.reader.next_line()
    assert chart.facts().json == {
        "viewer": "contacts",
        "resolutions": [{"size": SIZE, "bins": BINS, "balanced": False}],
        "sequences": [{"name": name, "length": length} for name, length in LENGTHS.items()],
    }
    assert chart.reader.line(before)["format"] == "cool"
    for x, y in PARTS:
        np.testing.assert_array_equal(chart.values(x, y), whole[slice(*y), slice(*x)])


def distinct(whole: Array, x: tuple[int, int], y: tuple[int, int], is_symmetric: bool) -> list[tuple[int, int]]:
    """The contacts of a part, each one time: a contact of a symmetric map and the one of its other half are the same."""
    places = ((row, column) for row in range(*y) for column in range(*x))
    return sorted({(min(place), max(place)) if is_symmetric else place for place in places if whole[place]})


@pytest.mark.parametrize("is_symmetric", [True, False])
def test_the_numbers_of_pairs(chart: Map, is_symmetric: bool) -> None:
    whole = contacts(is_symmetric)
    write(chart.path, whole, is_symmetric)
    weights = np.random.default_rng(5).uniform(0.5, 2, BINS)
    weights[[4, 21]] = np.nan
    parts = [{"x": x, "y": y} for x, y in PARTS]
    grant = chart.host.grant(chart.path.name)
    assert [one["balanced"] for one in chart.reader.read(grant, "pairs", resolution=0, parts=parts).json["parts"]] == [None] * len(PARTS)
    with h5py.File(chart.path, "r+") as file:
        file["bins/weight"] = weights
    told = chart.reader.read(chart.host.grant(chart.path.name), "pairs", resolution=0, parts=parts).json["parts"]
    for (x, y), one in zip(PARTS, told, strict=True):
        held = distinct(whole, (x[0], x[1]), (y[0], y[1]), is_symmetric)
        assert (one["filled"], one["sum"]) == (len(held), sum(whole[place] for place in held))
        top = one["highest"]
        assert top["value"] == whole[slice(*y), slice(*x)].max() == whole[top["row"], top["column"]]
        balanced = [whole[place] * weights[place[0]] * weights[place[1]] for place in held]
        np.testing.assert_allclose((one["balanced"]["mean"] or 0) * one["balanced"]["values"], np.nansum(balanced), rtol=1e-6)
    assert chart.reader.read(grant, "pairs", resolution=1, parts=parts).refusal[0] in (404, 409)
    beyond = [{"x": [0, BINS + 1], "y": [0, 1]}]
    assert chart.reader.read(chart.host.grant(chart.path.name), "pairs", resolution=0, parts=beyond).refusal == (404, "not_found")


def test_the_weights(chart: Map) -> None:
    whole = contacts()
    write(chart.path, whole)
    weights = np.random.default_rng(5).uniform(0.5, 2, BINS)
    weights[[4, 21]] = np.nan
    with h5py.File(chart.path, "r+") as file:
        file["bins/weight"] = weights
    assert chart.facts().json["resolutions"][0]["balanced"] is True
    expected = cooler.Cooler(str(chart.path)).matrix(balance=True)[:]
    for x, y in PARTS:
        np.testing.assert_allclose(chart.values(x, y, balanced=True), expected[slice(*y), slice(*x)], rtol=1e-6)
    assert np.isnan(chart.values([4, 5], [0, BINS], balanced=True)).all()


def test_many_resolutions(chart: Map, tmp_path: Path) -> None:
    write(tmp_path / "one.cool", contacts())
    cooler.zoomify_cooler(str(tmp_path / "one.cool"), str(chart.path), [100, 1_000, 200], chunksize=1_000)
    facts = chart.facts().json
    assert [(one["size"], one["bins"]) for one in facts["resolutions"]] == [(100, 31), (200, 16), (1_000, 4)]
    for at, one in enumerate(facts["resolutions"]):
        stored = cooler.Cooler(f"{chart.path}::resolutions/{one['size']}").matrix(balance=False)[:]
        np.testing.assert_array_equal(chart.values([0, one["bins"]], [0, one["bins"]], resolution=at), stored)


def test_a_part_that_the_map_does_not_have(chart: Map) -> None:
    write(chart.path, contacts())
    assert chart.read([0, BINS + 1], [0, 1]).refusal == (404, "not_found")
    assert chart.read([0, 1], [0, 1], resolution=1).refusal == (404, "not_found")
    assert chart.read([0, 1], [0, 1], balanced=True).refusal == (404, "not_found")
    wrong: list[list[Any]] = [[1, 1], [2, 1], [-1, 1], [0], [0, 1.5]]
    for x in wrong:
        assert chart.read(x, [0, 1]).refusal == (400, "bad_request")


def test_a_part_that_is_too_large(chart: Map) -> None:
    table = cooler.util.binnify(pd.Series({"chr1": 200_000}), SIZE)
    write(chart.path, np.eye(BINS, dtype=int), table=table)
    before = len(chart.host.requests)
    assert chart.read([0, 2_000], [0, 2_000]).refusal == (422, "too-large")
    assert len(chart.host.requests) - before < 20
    assert chart.values([0, 1_000], [0, 1_000]).sum() == BINS


def test_a_contact_that_comes_two_times(chart: Map) -> None:
    write(chart.path, contacts())
    with h5py.File(chart.path, "r+") as file:
        assert file["pixels/bin1_id"][5] == file["pixels/bin1_id"][6]
        file["pixels/bin2_id"][5] = file["pixels/bin2_id"][6]
    assert chart.read([0, BINS], [0, BINS]).refusal == UNSUPPORTED


def test_a_half_with_a_contact_of_the_other_half(chart: Map) -> None:
    write(chart.path, contacts())
    with h5py.File(chart.path, "r+") as file:
        at = file["indexes/bin1_offset"][4]
        file["pixels/bin2_id"][at] = 1
    assert chart.read([0, BINS], [0, BINS]).refusal == UNSUPPORTED


def test_bins_of_different_sizes(chart: Map) -> None:
    table = pd.DataFrame({"chrom": ["chr1"] * 3, "start": [0, 70, 300], "end": [70, 300, 1_950]})
    write(chart.path, np.eye(3, dtype=int), table=table)
    assert chart.facts().refusal == UNSUPPORTED


@pytest.mark.parametrize(
    ("name", "at", "value"),
    [
        ("pixels/bin2_id", 5, BINS),
        ("pixels/bin2_id", 5, -1),
        ("indexes/bin1_offset", 3, 1 << 40),
        ("indexes/bin1_offset", 3, -1),
        ("indexes/chrom_offset", 1, 19),
        # The contacts of one row then go to the row beside it, or to none.
        ("indexes/bin1_offset", 3, 60),
        ("indexes/bin1_offset", 0, 5),
        ("pixels/bin1_id", 5, 1),
        ("bins/start", 4, 450),
        ("bins/end", 4, 550),
        ("bins/end", 19, 2_000),
        ("bins/chrom", 4, 1),
        ("chroms/length", 0, 5_000),
        ("chroms/length", 0, -1),
    ],
)
def test_a_place_outside_of_the_map(chart: Map, name: str, at: int, value: int) -> None:
    write(chart.path, contacts())
    with h5py.File(chart.path, "r+") as file:
        numbers = file[name][:].astype("i8")
        numbers[at] = value
        del file[name]
        file[name] = numbers
    assert chart.read([0, BINS], [0, BINS]).refusal == UNSUPPORTED
