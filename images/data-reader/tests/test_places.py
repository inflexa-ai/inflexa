"""The arrays of a file that hold places, codes, or a mask.

The property: when one of these arrays does not have the form of the format, no read that uses it gives an answer. The form is the kind
of its numbers, one axis, the length, and the bounds. The tests put each wrong form into each of these arrays.
"""

import io
from collections.abc import Callable, Iterator
from pathlib import Path
from typing import Any

import anndata as ad
import h5py
import numpy as np
import pytest
import scipy.sparse as sp

from data_reader.cells import Cells
from data_reader.cells_hdf5 import opened
from data_reader.errors import ReadError
from data_reader.hdf5 import Hdf5
from data_reader.report import Report
from data_reader.request import Read
from data_reader.warm import Held
from tests.client import Reader, decoded
from tests.host import Host
from tests.study import CELLS, GENES, IDS

GENE: dict[str, Any] = {"kind": "feature", "feature": "CD3E", "part": 0}
TYPE: dict[str, Any] = {"kind": "column", "column": "cell_type"}
Edit = Callable[[Any], Any]


def with_middle(value: int, dtype: str = "i8") -> Edit:
    def edit(array: Any) -> Any:
        array = array.astype(dtype)
        array[len(array) // 2] = value
        return array

    return edit


def not_a_number(array: Any) -> Any:
    array = array.astype("f8")
    array[len(array) // 2] = np.nan
    return array


SHAPES: dict[str, Edit] = {
    "two columns": lambda a: np.stack([a, a], axis=1),
    "one column": lambda a: a[:, None],
    "one number": lambda a: a[0],
    "empty": lambda a: a[:0],
    "one less": lambda a: a[:-1],
    "one more": lambda a: np.append(a, a[-1:]),
    "text": lambda a: a.astype("S20"),
    "a group": lambda a: None,
}
KINDS: dict[str, Edit] = {
    "whole numbers as f8": lambda a: a.astype("f8"),
    "fractions": lambda a: a.astype("f8") + 0.5,
    "not a number": not_a_number,
}
ABOVE: dict[str, Edit] = {"above": with_middle(1 << 40), "above i8": with_middle((1 << 63) + 5, "u8")}
BELOW: dict[str, Edit] = {"one below": with_middle(-1), "below": with_middle(-5), "far below": with_middle(-(1 << 62))}

PLACES = {**SHAPES, **KINDS, **ABOVE, **BELOW}
CODES = {**PLACES, "one below": with_middle(-2)}
ARRAYS: list[tuple[str, str, dict[str, Any], dict[str, Edit]]] = [
    ("by_cell.h5ad", "X/indptr", GENE, PLACES),
    ("by_cell.h5ad", "X/indices", GENE, {**PLACES, "one above": with_middle(GENES)}),
    ("by_cell.h5ad", "X/data", GENE, SHAPES),
    ("by_gene.h5ad", "X/indptr", GENE, PLACES),
    ("by_gene.h5ad", "X/data", GENE, SHAPES),
    ("tenx.h5", "matrix/indptr", GENE, PLACES),
    ("tenx.h5", "matrix/indices", GENE, {**PLACES, "one above": with_middle(GENES)}),
    ("tenx.h5", "matrix/data", GENE, SHAPES),
    ("tenx.h5", "matrix/shape", GENE, PLACES),
    # The code -1 is a cell with no group.
    ("by_cell.h5ad", "obs/cell_type/codes", TYPE, CODES),
    ("old_categories.h5ad", "obs/cell_type", TYPE, CODES),
    ("old_categories.h5ad", "var/gene_symbol", {"kind": "features", "text": "cd3"}, CODES),
    ("records.h5ad", "X/indptr", GENE, PLACES),
    ("masked.h5ad", "obs/age/mask", {"kind": "column", "column": "age"}, PLACES),
    ("masked.h5ad", "obs/treated/mask", {"kind": "column", "column": "treated"}, PLACES),
    ("masked.h5ad", "var/gene_symbol/mask", {"kind": "features", "text": "cd3"}, PLACES),
    ("masked.h5ad", "var/_index/mask", {"kind": "features", "text": "cd3"}, PLACES),
    ("two.h5mu", "obsmap/prot", {"kind": "map", "map": "prot:X_umap"}, PLACES),
    ("two.h5mu", "obsmap/prot", {"kind": "feature", "feature": "prot:PROT1", "part": 0}, PLACES),
]


@pytest.mark.parametrize(
    ("name", "path", "asked", "edits"), ARRAYS, ids=[f"{name}-{path}-{asked['kind']}" for name, path, asked, _ in ARRAYS]
)
def test_an_array_of_another_form_gives_no_answer(
    reader: Reader, host: Host, files: Path, name: str, path: str, asked: dict[str, Any], edits: dict[str, Edit]
) -> None:
    assert reader.read(host.grant(name), **asked).status == 200
    given = {}
    for form, edit in edits.items():
        broken = files / f"form-{name}"
        broken.write_bytes((files / name).read_bytes())
        with h5py.File(broken, "r+") as file:
            array = edit(file[path][()])
            del file[path]
            if array is None:
                file.create_group(path)
            else:
                file[path] = array
        given[form] = reader.read(host.grant(broken.name), **asked).refusal
    # A column of another form is not in the facts, thus its name finds nothing.
    refusals = [(422, "unsupported"), (404, "not_found")] if asked["kind"] == "column" else [(422, "unsupported")]
    assert {form: refusal for form, refusal in given.items() if refusal not in refusals} == {}


def broken_pointers(good: Any, stored: int) -> Iterator[tuple[str, Any]]:
    """One wrong pointer at each kind of place, two pointers in the wrong order, and pointers that all move."""
    last = len(good) - 1
    for at in (0, 1, 2, last // 2, last - 1, last):
        for value in (-(1 << 62), -1, 0, 1, good[at] - 3, good[at] - 1, good[at] + 1, good[at] + 3, stored, stored + 1, 1 << 62):
            pointers = good.copy()
            pointers[at] = value
            yield f"{at}: {value}", pointers
    for at in (0, 1, last // 2, last - 1):
        pointers = good.copy()
        pointers[[at, at + 1]] = pointers[[at + 1, at]]
        yield f"{at} and {at + 1} change places", pointers
    yield "backwards", good[::-1].copy()
    yield "all one more", good + 1
    yield "all one less", good - 1
    yield "all zero", good * 0


@pytest.mark.parametrize(
    ("name", "group", "form", "shape"),
    [
        ("by_cell.h5ad", "X", sp.csr_matrix, (CELLS, GENES)),
        ("by_gene.h5ad", "X", sp.csc_matrix, (CELLS, GENES)),
        ("tenx.h5", "matrix", sp.csr_matrix, (CELLS, GENES)),
    ],
)
def test_broken_pointers_give_no_answer(files: Path, name: str, group: str, form: Any, shape: tuple[int, int]) -> None:
    """The pointers of the format start at 0, never go back, and end inside of the stored numbers. Numbers after the last pointer belong to
    no row, and scipy reads such a file too. Its own check of the pointers is not complete, thus only the numbers come from it."""
    with h5py.File(files / name) as file:
        data, indices, good = (file[group][part][()] for part in ("data", "indices", "indptr"))
    wrong, answers = {}, 0
    for case, pointers in broken_pointers(good.astype("i8"), len(data)):
        valid = pointers[0] == 0 and (pointers[1:] >= pointers[:-1]).all() and pointers[-1] <= len(data)
        expected = form((data, indices, pointers), shape=shape).toarray() if valid else None
        held = io.BytesIO((files / name).read_bytes())
        with h5py.File(held, "r+") as file:
            del file[group]["indptr"]
            file[group]["indptr"] = pointers
        # The first feature, one inside, and the last one: a read of one feature must see a defect of another one.
        for at in (0, 30, GENES - 1):
            try:
                read = Cells(opened(Hdf5(Held(held.getvalue()))), Report()).answer(Read("feature", CELLS, name=IDS[at]))
                given: Any = decoded(read)[1]["values"]
            except ReadError as error:
                given = error.code
            if expected is None and not (isinstance(given, str) and given == "unsupported"):
                wrong[f"{case}, feature {at}"] = "an answer"
            if expected is not None:
                answers += 1
                if not np.array_equal(given, expected[:, at]):
                    wrong[f"{case}, feature {at}"] = "other numbers"
    assert wrong == {}
    assert answers > 0


@pytest.mark.parametrize(("name", "group"), [("by_cell.h5ad", "X"), ("by_gene.h5ad", "X"), ("tenx.h5", "matrix")])
def test_numbers_after_the_last_pointer_belong_to_no_row(reader: Reader, host: Host, files: Path, name: str, group: str) -> None:
    """AnnData reads such a file, whatever is there."""
    longer = files / f"longer-{name}"
    longer.write_bytes((files / name).read_bytes())
    with h5py.File(longer, "r+") as file:
        for part, more in (("indices", [0, 30, 1 << 20]), ("data", [5, 5, 5])):
            array = np.append(file[group][part][()], more)
            del file[group][part]
            file[group][part] = array
    for at in (0, 30, GENES - 1):
        good, given = (reader.read(host.grant(path), "feature", feature=IDS[at], part=0) for path in (name, longer.name))
        assert (good.status, given.status) == (200, 200)
        np.testing.assert_array_equal(given.arrays["values"], good.arrays["values"])


@pytest.mark.parametrize("form", [sp.csr_matrix, sp.csc_matrix])
def test_a_square_matrix_by_its_encoding(files: Path, form: Any) -> None:
    """The lengths of a square matrix are right for both layouts, thus only the encoding tells a cell from a gene."""
    counts = np.arange(400, dtype="f4").reshape(20, 20)
    data = ad.AnnData(X=form(counts))
    data.write_h5ad(files / "square.h5ad")
    read = Read("feature", CELLS, name="3")

    def given(encoding: str | None) -> Any:
        with h5py.File(files / "square.h5ad", "r+") as file:
            if encoding is not None:
                file["X"].attrs["encoding-type"] = encoding
        return decoded(Cells(opened(Hdf5(Held((files / "square.h5ad").read_bytes()))), Report()).answer(read))[1]["values"]

    np.testing.assert_array_equal(given(None), counts[:, 3])
    for wrong in ("other_matrix", "CSC_matrix", "csc_matrix ", ""):
        with pytest.raises(ReadError) as error:
            given(wrong)
        assert error.value.code == "unsupported"


@pytest.mark.parametrize(
    ("name", "paths"),
    [
        ("tenx.h5", "matrix/features/id"),
        ("tenx.h5", "matrix/features/name"),
        ("tenx.h5", "matrix/features/id matrix/features/name"),
        ("study.loom", "row_attrs/Gene"),
        ("study.loom", "row_attrs/Accession"),
        ("study.loom", "row_attrs/Gene row_attrs/Accession"),
        ("by_cell.h5ad", "var/gene_symbol"),
        ("by_cell.h5ad", "var/gene_ids"),
    ],
)
@pytest.mark.parametrize("count", [0, GENES - 1, GENES + 1])
def test_names_of_another_count_than_the_features(reader: Reader, host: Host, files: Path, name: str, paths: str, count: int) -> None:
    """The place of a name in its list is the place of the feature in the matrix."""
    broken = files / f"names-{name}"
    broken.write_bytes((files / name).read_bytes())
    with h5py.File(broken, "r+") as file:
        for path in paths.split():
            if path in file:
                del file[path]
            file.create_dataset(path, data=[f"other{at}" for at in range(count)], dtype=h5py.string_dtype())
    for asked in ({"kind": "features", "text": "other"}, {"kind": "feature", "feature": f"other{GENES}", "part": 0}, GENE):
        assert reader.read(host.grant(broken.name), **asked).refusal == (422, "unsupported"), asked


@pytest.mark.parametrize("place", [-1, -(1 << 40), 700, 1 << 40])
def test_a_cell_outside_of_a_matrix_by_gene(reader: Reader, host: Host, files: Path, place: int) -> None:
    """A read of a gene uses only the numbers of this gene."""
    broken = files / "form-by_gene.h5ad"
    broken.write_bytes((files / "by_gene.h5ad").read_bytes())
    with h5py.File(broken, "r+") as file:
        cells = file["X/indices"][()].astype("i8")
        cells[1] = place
        del file["X/indices"]
        file["X/indices"] = cells
    assert reader.read(host.grant(broken.name), **GENE).refusal == (422, "unsupported")


@pytest.mark.parametrize("codes", [[0, 1, 2], [2, 0, 0], [0, 1.5, 0], [0, -2, 0]])
def test_a_code_outside_of_the_categories_of_the_names(reader: Reader, host: Host, files: Path, codes: list[float]) -> None:
    broken = files / "form-names.h5ad"
    broken.write_bytes((files / "by_cell.h5ad").read_bytes())
    with h5py.File(broken, "r+") as file:
        del file["var/gene_symbol"]
        file["var/gene_symbol/codes"], file["var/gene_symbol/categories"] = np.resize(codes, 60), ["one", "two"]
    assert reader.read(host.grant(broken.name), "features", text="o").refusal == (422, "unsupported")
