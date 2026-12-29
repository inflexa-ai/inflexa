"""A matrix of 10x as a folder of three text files, and the map that the reader makes for it."""

import gzip
from collections.abc import Callable, Iterator
from pathlib import Path
from typing import Any

import h5py
import numpy as np
import pytest

from tests.client import Answer, Reader
from tests.host import Host
from tests.study import CELLS, GENES

UNSUPPORTED = (422, "unsupported")
MATRIX = np.random.default_rng(4).poisson(0.4, (GENES, CELLS))
TYPES = ["Gene Expression"] * (GENES - 2) + ["Antibody Capture"] * 2
MAP = "Counts and genes"


class Folder:
    def __init__(self, reader: Reader, host: Host, folder: Path) -> None:
        self.reader, self.host, self.folder = reader, host, folder
        self.names = ["10x/matrix.mtx.gz", "10x/barcodes.tsv.gz", "10x/features.tsv.gz"]

    def write(self, matrix: str, barcodes: str, features: str, pack: Callable[[bytes], bytes] = gzip.compress) -> None:
        for name, text in zip(self.names, (matrix, barcodes, features), strict=True):
            (self.folder / name).parent.mkdir(exist_ok=True)
            (self.folder / name).write_bytes(pack(text.encode()))

    def read(self, kind: str, **asked: Any) -> Answer:
        return self.reader.read(self.host.grant(*self.names), kind, **asked)


@pytest.fixture
def tenx(reader: Reader, host: Host, files: Path) -> Iterator[Folder]:
    made = Folder(reader, host, files)
    yield made
    for name in made.names:
        (files / name).unlink(missing_ok=True)


def matrix(numbers: Any = MATRIX, *, head: str = "integer general", stored: int | None = None) -> str:
    places = np.argwhere(numbers.T)
    lines = [f"{feature + 1} {cell + 1} {numbers[feature, cell]}\n" for cell, feature in places]
    size = f"{numbers.shape[0]} {numbers.shape[1]} {len(lines) if stored is None else stored}\n"
    return f"%%MatrixMarket matrix coordinate {head}\n%a comment\n{size}{''.join(lines)}"


LINES = matrix().splitlines(keepends=True)
BARCODES = "".join(f"CELL{at}-1\n" for at in range(CELLS))
FEATURES = "".join(f"ENSG{at}\tGene{at}\t{kind}\n" for at, kind in enumerate(TYPES))


def check(read: Callable[..., Answer]) -> None:
    facts = read("facts").json
    assert (facts["viewer"], facts["cells"], facts["features"], facts["index"]) == ("cells", CELLS, GENES, "barcodes")
    assert facts["maps"] == [{"name": MAP, "axes": {"x": "Counts", "y": "Genes"}}]
    assert facts["columns"] == [{"name": "Counts", "kind": "values"}, {"name": "Genes", "kind": "values"}]
    genes = MATRIX[:-2]
    counts, found = genes.sum(axis=0), (genes > 0).sum(axis=0)
    shown = read("map", map=MAP).arrays
    np.testing.assert_array_equal(shown["x"], counts)
    np.testing.assert_array_equal(shown["y"], found)
    np.testing.assert_array_equal(read("column", column="Counts").arrays["values"], counts)
    np.testing.assert_array_equal(read("column", column="Genes").arrays["values"], found)
    # Also the numbers of an antibody, by the symbol and by the identifier.
    for name, row in (("Gene0", 0), (f"ENSG{GENES - 1}", GENES - 1)):
        np.testing.assert_array_equal(read("feature", feature=name, part=0).arrays["values"], MATRIX[row])
    middle = float(np.median(counts))
    region = {"map": MAP, "x": [middle, 1e9], "y": [0, 1e9]}
    inside = read("column", column="barcodes", region=region).json
    assert inside["matching"] == (counts >= middle).sum()
    assert set(inside["names"]) == {f"CELL{at}-1" for at in np.flatnonzero(counts >= middle)}


@pytest.mark.parametrize("pack", [bytes, gzip.compress])
def test_a_matrix_folder(tenx: Folder, pack: Callable[[bytes], bytes]) -> None:
    tenx.write(matrix(), BARCODES, FEATURES, pack)
    before = tenx.reader.next_line()
    check(tenx.read)
    assert tenx.reader.line(before)["format"] == "10x-folder"


def write_hdf5(path: Path) -> None:
    with h5py.File(path, "w") as file:
        cells, features = np.nonzero(MATRIX.T)
        group = file.create_group("matrix")
        group["barcodes"] = [f"CELL{at}-1".encode() for at in range(CELLS)]
        group["shape"], group["indices"], group["data"] = [GENES, CELLS], features, MATRIX[features, cells]
        group["indptr"] = np.concatenate([[0], np.cumsum(np.bincount(cells, minlength=CELLS))])
        group["features/id"] = [f"ENSG{at}".encode() for at in range(GENES)]
        group["features/name"] = [f"Gene{at}".encode() for at in range(GENES)]
        group["features/feature_type"] = [kind.encode() for kind in TYPES]


def test_the_same_sample_in_hdf5(reader: Reader, host: Host, files: Path) -> None:
    write_hdf5(files / "sample.h5")
    check(lambda kind, **asked: reader.read(host.grant("sample.h5"), kind, **asked))


@pytest.mark.parametrize(("features", "refusal"), [(GENES + 1, UNSUPPORTED), (100_000_000, (422, "too-large"))])
def test_a_count_of_features_that_is_wrong_in_hdf5(
    reader: Reader, host: Host, files: Path, features: int, refusal: tuple[int, str]
) -> None:
    write_hdf5(files / "sample.h5")
    with h5py.File(files / "sample.h5", "a") as file:
        del file["matrix/features/feature_type"]
        file["matrix/shape"][0] = features
    assert reader.read(host.grant("sample.h5"), "facts").refusal == refusal


def test_more_types_than_features_in_hdf5(reader: Reader, host: Host, files: Path) -> None:
    """The file declares 400 MB of types, and holds no byte of them. The facts refuse it before they make its texts."""
    write_hdf5(files / "sample.h5")
    with h5py.File(files / "sample.h5", "a") as file:
        del file["matrix/features/feature_type"]
        file["matrix/features"].create_dataset("feature_type", (100_000_000,), "S4", chunks=(1_000_000,))
    assert reader.read(host.grant("sample.h5"), "facts").refusal == UNSUPPORTED


def test_a_place_that_comes_two_times_in_hdf5(reader: Reader, host: Host, files: Path) -> None:
    write_hdf5(files / "sample.h5")
    with h5py.File(files / "sample.h5", "a") as file:
        file["matrix/indices"][2] = file["matrix/indices"][0]
        assert file["matrix/indptr"][1] > 2
    assert reader.read(host.grant("sample.h5"), "map", map=MAP).refusal == UNSUPPORTED


def test_a_large_hdf5_still_names_its_map(reader: Reader, host: Host, files: Path) -> None:
    """The file declares 640 MB of numbers, and holds no byte of them."""
    count = 80_000_000
    write_hdf5(files / "sample.h5")
    with h5py.File(files / "sample.h5", "a") as file:
        settings = h5py.h5p.create(h5py.h5p.DATASET_CREATE)
        settings.set_alloc_time(h5py.h5d.ALLOC_TIME_EARLY)
        settings.set_fill_time(h5py.h5d.FILL_TIME_NEVER)
        for name in ("indices", "data"):
            del file["matrix"][name]
            h5py.h5d.create(file["matrix"].id, name.encode(), h5py.h5t.NATIVE_INT32, h5py.h5s.create_simple((count,)), settings)
        file["matrix/indptr"][:] = np.linspace(0, count, CELLS + 1).astype("i8")
    grant = host.grant("sample.h5")
    assert [found["name"] for found in reader.read(grant, "facts").json["maps"]] == [MAP]
    assert reader.read(grant, "map", map=MAP).refusal == (422, "too-large")


def test_a_question_about_more_genes(tenx: Folder) -> None:
    tenx.write(matrix(), BARCODES, FEATURES)
    asked = {"table": None, "by": None, "measures": ["Gene3", "Counts", "Gene0"], "filters": [], "part": 0}
    [group] = tenx.read("aggregate", **asked).json["groups"]

    assert group["count"] == CELLS
    expected = [MATRIX[3], MATRIX[:-2].sum(axis=0), MATRIX[0]]
    assert [(one["sum"], one["above"]) for one in group["measures"]] == [(row.sum(), (row > 0).sum()) for row in expected]


def test_names_with_more_in_front(tenx: Folder) -> None:
    tenx.names = ["GSM1_S1_matrix.mtx.gz", "GSM1_S1_barcodes.tsv.gz", "GSM1_S1_genes.tsv.gz"]
    # A file from before Cell Ranger 3 has no types.
    tenx.write(matrix(), BARCODES, "".join(f"ENSG{at}\tGene{at}\n" for at in range(GENES)))
    np.testing.assert_array_equal(tenx.read("map", map=MAP).arrays["x"], MATRIX.sum(axis=0))


def test_a_matrix_with_no_gene(tenx: Folder) -> None:
    tenx.write(matrix(), BARCODES, FEATURES.replace("Gene Expression", "Peaks"))
    facts = tenx.read("facts").json
    assert (facts["maps"][0]["name"], facts["columns"][1]["name"]) == ("Counts and features", "Features")
    np.testing.assert_array_equal(tenx.read("column", column="Features").arrays["values"], (MATRIX > 0).sum(axis=0))


def test_more_than_one_block_of_gzip(tenx: Folder) -> None:
    text = matrix()
    tenx.write(text, BARCODES, FEATURES)
    (tenx.folder / tenx.names[0]).write_bytes(gzip.compress(text[:200].encode()) + gzip.compress(text[200:].encode()))
    check(tenx.read)


def test_a_matrix_over_many_pieces(tenx: Folder) -> None:
    """The reader takes the text in pieces of 4 MiB, thus a line can lie over the end of one."""
    numbers = np.random.default_rng(1).integers(1, 1_000, (1_000, 1_000))
    tenx.write(matrix(numbers), "".join(f"c{at}\n" for at in range(1_000)), "".join(f"g{at}\n" for at in range(1_000)))
    np.testing.assert_array_equal(tenx.read("map", map=MAP).arrays["x"], numbers.sum(axis=0))
    np.testing.assert_array_equal(tenx.read("feature", feature="g999", part=0).arrays["values"], numbers[999])


@pytest.mark.parametrize("missing", [1, 2])
def test_a_folder_that_is_not_complete(tenx: Folder, missing: int) -> None:
    tenx.write(matrix(), BARCODES, FEATURES)
    del tenx.names[missing]
    assert tenx.read("facts").refusal == UNSUPPORTED


def test_names_of_another_matrix(tenx: Folder) -> None:
    tenx.write(matrix(), BARCODES, FEATURES + "ENSG99\tGene99\tGene Expression\n")
    assert tenx.read("facts").refusal == UNSUPPORTED
    for barcodes in (BARCODES + "CELL99-1\n", BARCODES + "CELL99-1", BARCODES[: BARCODES.rindex("CELL")], ""):
        tenx.write(matrix(), barcodes, FEATURES)
        for asked in ({"kind": "facts"}, {"kind": "map", "map": MAP}, {"kind": "column", "column": "barcodes"}):
            assert tenx.read(**asked).refusal == UNSUPPORTED


def test_the_last_name_has_no_end_of_its_line(tenx: Folder) -> None:
    tenx.write(matrix(), BARCODES.removesuffix("\n"), FEATURES.removesuffix("\n"))
    check(tenx.read)


def test_a_matrix_with_no_order(tenx: Folder) -> None:
    """A place can come two times far from each other there, and the reader does not keep all of them."""
    tenx.write("".join([*LINES[:3], *np.random.default_rng(2).permutation(LINES[3:])]), BARCODES, FEATURES)
    assert tenx.read("map", map=MAP).refusal == UNSUPPORTED


@pytest.mark.parametrize("by", ["cell", "feature"])
def test_a_place_that_comes_two_times(tenx: Folder, by: str) -> None:
    """The second one is in the same piece of the text, or in the next one, because the pieces have 4 MiB."""
    size = 1_000
    places = [(feature, cell) for cell in range(1, size + 1) for feature in range(size, 0, -1)]
    if by == "feature":
        places = [(cell, feature) for feature, cell in places]
    names = [f"n{at}\n" for at in range(size)]
    for at in (5, *range(350_000, 450_000, 9_999)):
        # Beside a place of the same cell or of the same feature, and not beside its twin.
        twice = [*places[: at + 1], places[at - at % size], *places[at + 1 :]] if at % size else places
        text = "".join(f"{feature} {cell} 1\n" for feature, cell in twice)
        head = f"%%MatrixMarket matrix coordinate integer general\n{size} {size} {len(twice)}\n"
        tenx.write(head + text, "".join(names), "".join(names), bytes)
        answer = tenx.read("map", map=MAP)
        if twice is places:
            assert set(answer.arrays["y"]) == {size}
        else:
            assert answer.refusal == UNSUPPORTED, at


@pytest.mark.parametrize(
    "text",
    [
        "".join(LINES[:-1]),
        "".join([*LINES, "1 1 1\n"]),
        "".join([*LINES[:-1], f"{GENES + 1} 1 1\n"]),
        "".join([*LINES[:-1], "1 0 1\n"]),
        "".join([*LINES[:-1], "1 1\n"]),
        "".join([*LINES[:-1], "1 1 many\n"]),
        matrix(head="integer symmetric"),
        matrix(head="complex general"),
        "not a matrix\n",
        "",
    ],
)
def test_a_broken_matrix(tenx: Folder, text: str) -> None:
    tenx.write(text, BARCODES, FEATURES)
    for asked in ({"kind": "map", "map": MAP}, {"kind": "feature", "feature": "Gene0", "part": 0}):
        assert tenx.read(**asked).refusal == UNSUPPORTED


def test_a_grant_with_other_files(tenx: Folder) -> None:
    """A decoder gets the matrix and its two tables, and no other file of the grant."""
    tenx.write(matrix(), BARCODES, FEATURES)
    others = ["10x/other.h5ad", "GSM2_features.tsv.gz"]
    for name in others:
        (tenx.folder / name).write_bytes(b"of another sample")
    tenx.names = [tenx.names[0], *others, *tenx.names[1:]]
    before = len(tenx.host.requests)
    check(tenx.read)
    asked = {path.split("?")[0].removeprefix("/files/") for path, _ in tenx.host.requests[before:]}
    assert asked == {name for name in tenx.names if name not in others}


@pytest.mark.parametrize(
    "lines",
    [
        # As many numbers as two lines have, and not three in each.
        ["1 1 1 2\n", "1 1\n"],
        ["1.5 1 1\n", "2 1 1\n"],
        ["1 1.5 1\n", "2 1 1\n"],
        ["1 1 1\n", "2 1 1" + " " * 5_000_000],
    ],
)
def test_a_line_that_is_no_triplet(tenx: Folder, lines: list[str]) -> None:
    size = f"{GENES} {CELLS} 2\n"
    tenx.write(f"%%MatrixMarket matrix coordinate integer general\n{size}{''.join(lines)}", BARCODES, FEATURES)
    assert tenx.read("map", map=MAP).refusal == UNSUPPORTED


def test_a_matrix_whose_gzip_is_cut(tenx: Folder) -> None:
    tenx.write(matrix(), BARCODES, FEATURES)
    path = tenx.folder / tenx.names[0]
    path.write_bytes(path.read_bytes()[:-9])
    assert tenx.read("map", map=MAP).refusal == UNSUPPORTED


def test_a_size_without_end(tenx: Folder) -> None:
    tenx.write(f"%%MatrixMarket matrix coordinate integer general\n{GENES} 2000000000 0\n", BARCODES, FEATURES)
    for asked in ({"kind": "facts"}, {"kind": "map", "map": MAP}, {"kind": "feature", "feature": "Gene0", "part": 0}):
        assert tenx.read(**asked).refusal == (422, "too-large")
