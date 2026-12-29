"""The answers over groups of cells, compared with the values that AnnData reads from the same file."""

import json
from collections import defaultdict
from pathlib import Path
from typing import Any

import anndata as ad
import numpy as np
import pytest

from tests.client import Reader
from tests.host import Host
from tests.study import CELLS, SYMBOLS

LAYOUTS = ["by_cell.h5ad", "by_cell_gzip.h5ad", "by_gene.h5ad", "dense.h5ad", "records.h5ad", "study.loom"]
SQUARE = {"kind": "box", "x": [-0.5, 0.5], "y": [-0.4, 0.6]}
NOBODY = {"kind": "range", "column": "quality", "from": 5, "to": 6, "exclude": False}
# A right angle at the smallest numbers, thus a cell is inside when it is below the line between the other two corners.
CORNER = [[-1, -1], [0.95, -1], [-1, 60.5]]
BOW = {"kind": "lasso", "corners": [[-1, -1], [1, 1], [1, -1], [-1, 1]]}


def axis(name: str, **scale: Any) -> dict[str, Any]:
    return {"column": name, "log": False, "zero": None, **scale}


def plane(region: dict[str, Any], exclude: bool = False) -> dict[str, Any]:
    return {"kind": "region", "region": region, "exclude": exclude}


def asked(
    reader: Reader, grant: str, by: str | None, measures: list[str] | None = None, filters: list[Any] | None = None
) -> dict[Any, Any]:
    """The whole answer: the parts of it, added up."""
    measures = measures or []
    form: dict[str, Any] = {"table": None, "by": by, "measures": measures, "filters": filters or []}
    first = reader.read(grant, "aggregate", part=0, **form)
    assert first.status == 200, first.json
    answers = [first, *(reader.read(grant, "aggregate", part=part, **form) for part in range(1, first.json["parts"]))]
    out: dict[Any, Any] = {"matching": 0, "groups": defaultdict(lambda: np.zeros(1 + 3 * len(measures)))}
    for answer in answers:
        assert answer.json["rows"] == CELLS
        out["matching"] += answer.json["matching"]
        for group in answer.json["groups"]:
            numbers = [number for one in group["measures"] for number in (one["count"], one["sum"], one["above"])]
            out["groups"][group["name"]] += [group["count"], *numbers]
    return out


def column(data: ad.AnnData, name: str) -> np.ndarray[Any, Any]:
    return np.array(data.obs[name].astype(object).where(data.obs[name].notna(), None), dtype=object)


@pytest.mark.parametrize("name", LAYOUTS)
def test_genes_and_columns_by_group_are_equal_to_anndata(reader: Reader, host: Host, files: Path, name: str) -> None:
    data = ad.read_h5ad(files / "by_cell.h5ad")
    genes = data.X.toarray()
    measured = {
        "CD3E": genes[:, SYMBOLS.index("CD3E")],
        "GENE3": genes[:, SYMBOLS.index("GENE3")],
        "n_counts": data.obs["n_counts"].to_numpy(),
    }
    found = asked(reader, host.grant(name), "cell_type", list(measured))
    types = column(data, "cell_type")
    assert found["matching"] == CELLS
    assert found["groups"].keys() == set(types)
    for kind, numbers in found["groups"].items():
        mine = types == kind
        expected = [
            mine.sum(),
            *(number for one in measured.values() for number in (mine.sum(), one[mine].sum(dtype="f8"), (one[mine] > 0).sum())),
        ]
        np.testing.assert_allclose(numbers, expected, rtol=1e-12)


def test_no_group_is_one_group_with_all_cells(reader: Reader, host: Host) -> None:
    answer = reader.read(host.grant("by_cell.h5ad"), "aggregate", table=None, by=None, measures=[], filters=[], part=0).json
    assert answer == {"rows": CELLS, "matching": CELLS, "parts": 1, "groups": [{"name": None, "count": CELLS, "measures": []}]}


def test_a_count_goes_over_all_cells_and_not_over_the_sample(reader: Reader, host: Host) -> None:
    answer = reader.read(host.grant("by_cell.h5ad"), "aggregate", limit=10, table=None, by="sample", measures=[], filters=[], part=0).json
    assert sum(group["count"] for group in answer["groups"]) == CELLS


def cases(data: ad.AnnData) -> dict[str, tuple[dict[str, Any], np.ndarray[Any, Any]]]:
    """Each kind of a filter, and the cells that it keeps."""
    x, y = data.obsm["X_umap"][:, 0], data.obsm["X_umap"][:, 1]
    types, quality, counts = column(data, "cell_type"), data.obs["quality"].to_numpy(), data.obs["n_counts"].to_numpy()
    genes = data.X.toarray()
    gene, other = genes[:, SYMBOLS.index("CD3E")], genes[:, SYMBOLS.index("GENE3")]
    below = quality / 1.95 + counts / 61.5 < 1 - 1 / 1.95 - 1 / 61.5
    in_box = (x >= -0.5) & (x <= 0.5) & (y >= -0.4) & (y <= 0.6)
    in_bow = (abs(x) < 1) & (abs(y) < abs(x))
    t = np.array([kind == "T cell" for kind in types])
    absent = np.array([kind is None for kind in types])
    text = np.array([(kind or "").lower() for kind in types])
    return {
        "box": ({"kind": "region", "map": "X_umap", "region": SQUARE, "exclude": False}, in_box),
        "outside of a box": ({"kind": "region", "map": "X_umap", "region": SQUARE, "exclude": True}, ~in_box),
        "lasso that crosses itself": ({"kind": "region", "map": "X_umap", "region": BOW, "exclude": False}, in_bow),
        "box on two columns": (
            plane({"kind": "box", "x": {"column": "quality", "from": 0.2, "to": 0.7}, "y": {"column": "n_counts", "from": 10, "to": 40}}),
            (quality >= 0.2) & (quality <= 0.7) & (counts >= 10) & (counts <= 40),
        ),
        "box on a gene and a column": (
            plane({"kind": "box", "x": {"column": "CD3E", "from": 0.5, "to": 99}, "y": {"column": "quality", "from": 0, "to": 0.5}}),
            (gene >= 0.5) & (quality <= 0.5),
        ),
        "outside of a box on two genes": (
            plane({"kind": "box", "x": {"column": "CD3E", "from": 0, "to": 0}, "y": {"column": "GENE3", "from": 0, "to": 0}}, exclude=True),
            (gene != 0) | (other != 0),
        ),
        "lasso on two columns": (
            plane({"kind": "lasso", "x": axis("quality"), "y": axis("n_counts"), "corners": CORNER}),
            below,
        ),
        "lasso on a logarithm, where 0 has the place of 0.01": (
            plane(
                {
                    "kind": "lasso",
                    "x": axis("CD3E", log=True, zero=0.01),
                    "y": axis("quality"),
                    "corners": [[0.001, -1], [1.5, -1], [1.5, 2], [0.001, 2]],
                }
            ),
            gene < 1.5,
        ),
        "lasso on a logarithm, where 0 has no place": (
            plane(
                {
                    "kind": "lasso",
                    "x": axis("CD3E", log=True),
                    "y": axis("quality"),
                    "corners": [[0, -1], [1.5, -1], [1.5, 2], [0, 2]],
                }
            ),
            (gene < 1.5) & (gene > 0),
        ),
        "set": ({"kind": "set", "column": "cell_type", "values": ["T cell", "no such"], "exclude": False}, t),
        "not in a set, thus also the cells with no type": (
            {"kind": "set", "column": "cell_type", "values": ["T cell"], "exclude": True},
            ~t,
        ),
        "set of numbers": (
            {"kind": "set", "column": "n_counts", "values": ["30", "3.1e1", "x"], "exclude": False},
            (counts == 30) | (counts == 31),
        ),
        "range": ({"kind": "range", "column": "quality", "from": 0.2, "to": 0.7, "exclude": False}, (quality >= 0.2) & (quality <= 0.7)),
        "range in one group": (
            {
                "kind": "range",
                "column": "quality",
                "from": 0,
                "to": 0.5,
                "group": {"column": "cell_type", "value": "T cell"},
                "exclude": True,
            },
            ~((quality <= 0.5) & t),
        ),
        "range in the cells with no group": (
            {"kind": "range", "column": "quality", "from": 0, "to": 0.5, "group": {"column": "cell_type", "value": None}, "exclude": False},
            (quality <= 0.5) & absent,
        ),
        "number": ({"kind": "number", "column": "quality", "test": "greaterThan", "value": 0.9}, quality > 0.9),
        "number of a gene": ({"kind": "number", "column": "CD3E", "test": "greaterThan", "value": 0}, gene > 0),
        "text": ({"kind": "text", "column": "cell_type", "test": "contains", "value": "CELL"}, np.char.find(text, "cell") >= 0),
        "not this text, and a missing one never passes": (
            {"kind": "text", "column": "cell_type", "test": "notContains", "value": "cell"},
            (np.char.find(text, "cell") < 0) & ~absent,
        ),
        "blank": ({"kind": "blank", "column": "cell_type", "exclude": False}, absent),
        "not blank": ({"kind": "blank", "column": "cell_type", "exclude": True}, ~absent),
    }


@pytest.mark.parametrize("name", ["by_cell.h5ad", "by_gene.h5ad"])
def test_each_filter_keeps_the_cells_that_the_page_keeps(reader: Reader, host: Host, files: Path, name: str) -> None:
    data = ad.read_h5ad(files / "by_cell.h5ad")
    samples = column(data, "sample")
    for told, (one, kept) in cases(data).items():
        found = asked(reader, host.grant(name), "sample", filters=[one])
        expected = {sample: [(samples[kept] == sample).sum()] for sample in set(samples[kept])}
        assert 0 < kept.sum() < CELLS, told
        assert (found["matching"], {key: [*value] for key, value in found["groups"].items()}) == (kept.sum(), expected), told


def test_a_cell_passes_each_filter(reader: Reader, host: Host, files: Path) -> None:
    data = ad.read_h5ad(files / "by_cell.h5ad")
    chosen = [cases(data)[told] for told in ("outside of a box", "range", "number of a gene")]
    kept = np.logical_and.reduce([kept for _, kept in chosen])
    assert asked(reader, host.grant("by_cell.h5ad"), None, filters=[one for one, _ in chosen])["matching"] == kept.sum() > 0


def test_a_missing_number_is_in_no_mean(reader: Reader, host: Host) -> None:
    found = asked(reader, host.grant("masked.h5ad"), None, ["age"])
    ages = [i for i in range(CELLS) if i % 7]
    assert [*found["groups"][None]] == [CELLS, len(ages), sum(ages), len(ages)]


def test_no_cell_that_matches(reader: Reader, host: Host) -> None:
    answer = reader.read(host.grant("by_cell.h5ad"), "aggregate", table=None, by="sample", measures=["CD3E"], filters=[NOBODY], part=0)
    assert answer.json == {"rows": CELLS, "matching": 0, "parts": 1, "groups": []}


@pytest.mark.parametrize(
    ("form", "refusal"),
    [
        ({"by": "no such"}, (404, "not_found")),
        ({"measures": ["no such"]}, (404, "not_found")),
        ({"filters": [{"kind": "blank", "column": "no such", "exclude": False}]}, (404, "not_found")),
        ({"filters": [{"kind": "region", "map": "no such", "region": SQUARE, "exclude": False}]}, (404, "not_found")),
        (
            {"filters": [plane({"kind": "lasso", "x": axis("no such"), "y": axis("quality"), "corners": CORNER})]},
            (404, "not_found"),
        ),
        ({"part": 1}, (400, "bad_request")),
        (
            {"filters": [NOBODY, plane({"kind": "lasso", "x": axis("cell_type"), "y": axis("CD3E"), "corners": CORNER})]},
            (400, "bad_request"),
        ),
        (
            {"filters": [plane({"kind": "lasso", "x": axis("quality", zero=0), "y": axis("quality"), "corners": CORNER})]},
            (400, "bad_request"),
        ),
        (
            {"filters": [plane({"kind": "lasso", "x": {"column": "quality"}, "y": axis("quality"), "corners": CORNER})]},
            (400, "bad_request"),
        ),
        ({"by": "quality"}, (400, "bad_request")),
        ({"table": ""}, (404, "not_found")),
        ({"measures": ["cell_type"]}, (400, "bad_request")),
        ({"measures": ["CD3E", "CD3E"]}, (400, "bad_request")),
        ({"measures": [f"GENE{i}" for i in range(51)]}, (400, "bad_request")),
        ({"filters": [{"kind": "number", "column": "cell_type", "test": "equals", "value": 1}]}, (400, "bad_request")),
        ({"filters": [{"kind": "text", "column": "quality", "test": "equals", "value": "1"}]}, (400, "bad_request")),
        ({"filters": [{"kind": "rows", "rows": [{"row": 0, "name": "cell0"}], "exclude": False}]}, (400, "bad_request")),
        ({"filters": [{"kind": "blank", "column": "quality"}]}, (400, "bad_request")),
        ({"filters": [{"kind": "range", "column": "quality", "from": 2, "to": 1, "exclude": False}]}, (400, "bad_request")),
        ({"filters": [{"kind": "blank", "column": "quality", "exclude": False}] * 34}, (400, "bad_request")),
        ({"filters": [NOBODY, {"kind": "text", "column": "CD3E", "test": "equals", "value": "1"}]}, (400, "bad_request")),
    ],
)
def test_a_question_that_the_reader_cannot_answer_is_refused(
    reader: Reader, host: Host, form: dict[str, Any], refusal: tuple[int, str]
) -> None:
    question = {"table": None, "by": None, "measures": [], "filters": [], "part": 0, **form}
    assert reader.read(host.grant("by_cell.h5ad"), "aggregate", **question).refusal == refusal


def test_the_answer_is_json(reader: Reader, host: Host) -> None:
    form: dict[str, Any] = {"kind": "aggregate", "table": None, "by": None, "measures": [], "filters": [], "part": 0}
    answer = reader.post(json.dumps({"grant": host.grant("by_cell.h5ad"), "limit": 1, "read": form}).encode())
    assert (answer.status, answer.headers["Content-Type"]) == (200, "application/json")


def test_the_spread_of_the_numbers(reader: Reader, host: Host, files: Path) -> None:
    data = ad.read_h5ad(files / "by_cell.h5ad")
    quality = data.obs["quality"].to_numpy()
    answer = reader.read(host.grant("by_cell.h5ad"), "aggregate", table=None, by="n_counts", measures=["quality"], filters=[], part=0).json
    assert {group["name"] for group in answer["groups"]} == {str(int(count)) for count in data.obs["n_counts"]}
    for group in answer["groups"]:
        mine = quality[data.obs["n_counts"].to_numpy() == int(group["name"])]
        [measure] = group["measures"]
        assert measure["spread"] == {"min": mine.min(), "median": pytest.approx(np.median(mine)), "max": mine.max()}
