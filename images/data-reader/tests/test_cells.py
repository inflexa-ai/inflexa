"""The reads of a file of cells, compared with the values that AnnData reads from the same file."""

from pathlib import Path
from typing import Any

import anndata as ad
import h5py
import mudata as md
import numpy as np
import pytest
import scipy.sparse as sp

from tests.client import Reader
from tests.host import Host
from tests.study import CELLS, GENES, IDS, NO_SYMBOL, SYMBOLS, TYPES, write_table

RECORDS = ["records.h5ad", "records_by_gene.h5ad", "records_dense.h5ad"]
H5AD = [
    "by_cell.h5ad",
    "by_cell_gzip.h5ad",
    "by_gene.h5ad",
    "dense.h5ad",
    "dense_gzip.h5ad",
    "masked.h5ad",
    "old_categories.h5ad",
    *RECORDS,
]
STUDY = [*H5AD, "study.loom", "tenx.h5"]
# The column with the names of the cells in the files that have another one than AnnData.
INDEX = {**dict.fromkeys(RECORDS, "index"), "study.loom": "CellID", "tenx.h5": "barcodes"}


@pytest.mark.parametrize("name", H5AD)
def test_facts_name_the_maps_the_columns_and_the_counts(reader: Reader, host: Host, name: str) -> None:
    facts = reader.read(host.grant(name), "facts").json
    masked = [{"name": "age", "kind": "values"}, {"name": "treated", "kind": "groups"}] if name == "masked.h5ad" else []
    columns = [*facts.pop("columns")]
    assert facts == {
        "viewer": "cells",
        "cells": CELLS,
        "matching": CELLS,
        "shown": CELLS,
        "features": GENES,
        "featureParts": 1,
        "index": INDEX.get(name, "_index"),
        "maps": [{"name": "X_pca", "axes": {"x": "PC 1", "y": "PC 2"}}, {"name": "X_umap", "axes": {"x": "UMAP 1", "y": "UMAP 2"}}],
    }
    assert columns == [
        {"name": "cell_type", "kind": "groups"},
        {"name": "sample", "kind": "groups"},
        {"name": "doublet", "kind": "groups"},
        {"name": "n_counts", "kind": "values"},
        {"name": "quality", "kind": "values"},
        {"name": "barcode_hash", "kind": "values"},
        *masked,
    ]


def test_a_file_with_no_map(reader: Reader, host: Host, files: Path) -> None:
    data = ad.read_h5ad(files / "by_cell.h5ad")
    del data.obsm
    data.write_h5ad(files / "no_map.h5ad")
    facts = reader.read(host.grant("no_map.h5ad"), "facts").json
    assert (facts["cells"], facts["features"], facts["maps"]) == (CELLS, GENES, [])


def test_the_content_and_not_the_name_gives_the_format(reader: Reader, host: Host, files: Path) -> None:
    (files / "cells.h5ad").write_bytes((files / "tenx.h5").read_bytes())
    facts = reader.read(host.grant("cells.h5ad"), "facts").json
    assert facts == reader.read(host.grant("tenx.h5"), "facts").json
    assert (facts["viewer"], facts["cells"]) == ("cells", CELLS)


@pytest.mark.parametrize("name", H5AD)
def test_maps_and_columns_are_equal_to_anndata(reader: Reader, host: Host, files: Path, name: str) -> None:
    grant, data = host.grant(name), ad.read_h5ad(files / ("by_cell.h5ad" if name == "old_categories.h5ad" else name))
    for map_name in ("X_pca", "X_umap"):
        answer = reader.read(grant, "map", map=map_name)
        assert answer.json["shown"] == CELLS
        np.testing.assert_array_equal(answer.arrays["x"], data.obsm[map_name][:, 0].astype("f4"))
        np.testing.assert_array_equal(answer.arrays["y"], data.obsm[map_name][:, 1].astype("f4"))
    for column in ("n_counts", "quality", "barcode_hash"):
        np.testing.assert_array_equal(reader.read(grant, "column", column=column).arrays["values"], data.obs[column])
    for column in ("cell_type", "sample", "doublet"):
        assert groups(reader, grant, column) == [None if value != value else str(value) for value in data.obs[column]]


def groups(reader: Reader, grant: str, column: str) -> list[str | None]:
    answer = reader.read(grant, "column", column=column)
    names = answer.json["names"]
    assert len(set(names)) == len(names)
    codes = answer.arrays["codes"]
    assert codes.dtype == "i1" and codes.min() >= -1
    return [None if code == -1 else names[code] for code in codes]


def cell_names(reader: Reader, grant: str, **asked: Any) -> list[str | None]:
    """The name of each shown cell, from the column that the facts name."""
    facts = reader.read(grant, "facts", **asked).json
    assert facts["index"] not in [column["name"] for column in facts["columns"]]
    answer = reader.read(grant, "column", column=facts["index"], **asked)
    names, codes = answer.json["names"], answer.arrays["codes"]
    assert (answer.json["shown"], len(codes)) == (facts["shown"], facts["shown"])
    assert set(codes) - {-1} == set(range(len(names)))
    return [None if code == -1 else names[code] for code in codes]


@pytest.mark.parametrize("name", [*STUDY, "two.h5mu"])
def test_the_names_of_the_cells(reader: Reader, host: Host, files: Path, name: str) -> None:
    expected = md.read_h5mu(files / name).obs_names if name == "two.h5mu" else [f"cell{i}" for i in range(CELLS)]
    assert cell_names(reader, host.grant(name)) == list(expected)


def test_only_the_shown_cells_have_a_name_in_the_answer(reader: Reader, host: Host, files: Path) -> None:
    grant, x = host.grant("by_cell.h5ad"), ad.read_h5ad(files / "by_cell.h5ad").obsm["X_umap"][:, 0]
    assert cell_names(reader, grant, limit=7) == [f"cell{i * CELLS // 7}" for i in range(7)]
    region = {"map": "X_umap", "x": [1, 100], "y": [-100, 100]}
    assert cell_names(reader, grant, region=region) == [f"cell{i}" for i in np.flatnonzero(x >= 1)]


def test_two_cells_with_one_name_and_a_cell_with_none(reader: Reader, host: Host, files: Path) -> None:
    (files / "twins.h5").write_bytes((files / "tenx.h5").read_bytes())
    with h5py.File(files / "twins.h5", "r+") as file:
        file["matrix/barcodes"][:3] = [b"twin", b"", b"twin"]
    assert cell_names(reader, host.grant("twins.h5"))[:4] == ["twin", None, "twin", "cell3"]


def test_a_file_with_no_names_of_cells(reader: Reader, host: Host, files: Path) -> None:
    for name, names in (("absent.h5", None), ("short.h5", np.array(["cell0"], "S"))):
        (files / name).write_bytes((files / "tenx.h5").read_bytes())
        with h5py.File(files / name, "r+") as file:
            del file["matrix/barcodes"]
            if names is not None:
                file["matrix/barcodes"] = names
        grant = host.grant(name)
        assert reader.read(grant, "facts").json["index"] is None
        assert reader.read(grant, "column", column="barcodes").refusal == (404, "not_found")


def test_names_that_do_not_fit_into_an_answer(reader: Reader, host: Host, files: Path) -> None:
    count = 250_000
    with h5py.File(files / "many.h5ad", "w") as file:
        for table, size in (("obs", count), ("var", 1)):
            file.create_group(table).attrs["_index"] = "names"
            file[table]["names"] = np.char.add(np.arange(size).astype("S6"), b"-AAACCTGAGAA")
    grant = host.grant("many.h5ad")
    assert reader.read(grant, "column", column="names").refusal == (422, "too-large")
    assert cell_names(reader, grant, limit=1000)[1] == "250-AAACCTGAGAA"


def test_columns_with_a_mask(reader: Reader, host: Host) -> None:
    grant = host.grant("masked.h5ad")
    ages = reader.read(grant, "column", column="age").arrays["values"]
    np.testing.assert_array_equal(ages, [np.nan if i % 7 == 0 else i for i in range(CELLS)])
    assert groups(reader, grant, "treated") == [None if i % 5 == 0 else str(i % 2 == 0) for i in range(CELLS)]


@pytest.mark.parametrize("name", STUDY)
def test_the_same_gene_from_each_layout(reader: Reader, host: Host, files: Path, name: str) -> None:
    grant, matrix = host.grant(name), ad.read_h5ad(files / "by_cell.h5ad").X.toarray()
    for at in (0, 2, GENES - 1):
        np.testing.assert_array_equal(reader.feature(grant, SYMBOLS[at]), matrix[:, at])
        np.testing.assert_array_equal(reader.feature(grant, IDS[at]), matrix[:, at])


@pytest.mark.parametrize("name", ["by_cell.h5ad", "old_categories.h5ad", *RECORDS])
def test_the_search_finds_a_symbol_and_not_its_code(reader: Reader, host: Host, name: str) -> None:
    grant = host.grant(name)
    assert reader.read(grant, "features", text="twin").json == {"names": [IDS[3], IDS[4]]}


def with_field(file: h5py.File, table: str, name: str, values: Any, **settings: Any) -> None:
    records = file[table][()]
    del file[table]
    write_table(file, table, {**{field: records[field] for field in records.dtype.names}, name: values}, **settings)


def test_a_name_in_both_tables_has_the_categories_of_only_one(reader: Reader, host: Host, files: Path) -> None:
    """AnnData kept one list of categories for the two columns, and did not write whose it is."""
    (files / "both.h5ad").write_bytes((files / "records.h5ad").read_bytes())
    with h5py.File(files / "both.h5ad", "r+") as file:
        with_field(file, "obs", "gene_symbol", np.zeros(CELLS, "i1"))
        with_field(file, "var", "sample", np.zeros(GENES, "f4"))
    grant = host.grant("both.h5ad")
    assert "gene_symbol" not in [column["name"] for column in reader.read(grant, "facts").json["columns"]]
    assert reader.read(grant, "column", column="gene_symbol").refusal == (404, "not_found")
    assert reader.read(grant, "column", column="sample").json["names"] == ["S0", "S1", "S2"]
    assert reader.read(grant, "features", text="cd3").json == {"names": []}
    assert reader.read(grant, "features", text=IDS[7]).json == {"names": [IDS[7]]}


def test_the_index_of_the_other_table_hides_no_column(reader: Reader, host: Host, files: Path) -> None:
    (files / "index.h5ad").write_bytes((files / "records.h5ad").read_bytes())
    with h5py.File(files / "index.h5ad", "r+") as file:
        del file["var"]
        write_table(file, "var", {"cell_type": np.arange(GENES)})
    assert set(groups(reader, host.grant("index.h5ad"), "cell_type")) == {None, *TYPES}


def test_the_names_of_groups_in_uns(reader: Reader, host: Host, files: Path) -> None:
    (files / "uns.h5ad").write_bytes((files / "records.h5ad").read_bytes())
    with h5py.File(files / "uns.h5ad", "r+") as file:
        for name in ("one", "a/b", "/top", "wrong"):
            with_field(file, "obs", name, np.zeros(CELLS, "i1"))
        # An old writer can store a list with one entry as one text.
        file["uns/one_categories"], file["uns/a/b_categories"] = "only", ["first"]
        file["top_categories"] = ["outside"]
        file.create_group("uns/wrong_categories")
    grant = host.grant("uns.h5ad")
    assert groups(reader, grant, "one") == ["only"] * CELLS
    assert groups(reader, grant, "a/b") == ["first"] * CELLS
    np.testing.assert_array_equal(reader.read(grant, "column", column="/top").arrays["values"], np.zeros(CELLS))
    assert reader.read(grant, "column", column="wrong").refusal == (404, "not_found")


@pytest.mark.parametrize("name", ["study.loom", "old_categories.h5ad"])
def test_groups_of_the_other_layouts(reader: Reader, host: Host, files: Path, name: str) -> None:
    expected = [None if value != value else value for value in ad.read_h5ad(files / "by_cell.h5ad").obs["cell_type"]]
    assert groups(reader, host.grant(name), "cell_type") == expected


def test_symbols_whose_list_is_a_group_are_no_symbols(reader: Reader, host: Host, files: Path) -> None:
    (files / "symbols.h5ad").write_bytes((files / "records.h5ad").read_bytes())
    with h5py.File(files / "symbols.h5ad", "r+") as file:
        names = file["uns/gene_symbol_categories"][()]
        del file["uns/gene_symbol_categories"]
        file["uns/gene_symbol_categories/values"], file["uns/gene_symbol_categories/mask"] = names, np.zeros(len(names), bool)
    grant = host.grant("symbols.h5ad")
    assert reader.read(grant, "features", text="cd3").json == {"names": []}
    assert reader.read(grant, "features", text=IDS[7]).json == {"names": [IDS[7]]}


def test_a_matrix_with_the_attributes_of_two_layouts(reader: Reader, host: Host, files: Path) -> None:
    """The matrix has as many cells as genes, thus its shape does not show the wrong one."""
    square = ad.AnnData(sp.csr_matrix(np.triu(np.ones((4, 4), "f4"))))
    square.write_h5ad(files / "square.h5ad")
    for name in ("csr", "csc"):
        with h5py.File(files / "square.h5ad", "r+") as file:
            file["X"].attrs.update({"h5sparse_format": name, "h5sparse_shape": [4, 4]})
        answer = reader.read(host.grant("square.h5ad"), "feature", feature="1", part=0)
        if name == "csr":
            np.testing.assert_array_equal(answer.arrays["values"], [1, 1, 0, 0])
        else:
            assert answer.refusal == (422, "unsupported")


def test_a_loom_file_with_arrays_that_have_the_names_of_tables(reader: Reader, host: Host, files: Path) -> None:
    (files / "more.loom").write_bytes((files / "study.loom").read_bytes())
    with h5py.File(files / "more.loom", "r+") as file:
        file["obs"], file["var"] = np.arange(3), np.arange(3)
    assert reader.read(host.grant("more.loom"), "facts").json["cells"] == CELLS


def test_the_map_of_a_loom_file(reader: Reader, host: Host, files: Path) -> None:
    grant = host.grant("study.loom")
    facts = reader.read(grant, "facts").json
    assert [m["name"] for m in facts["maps"]] == ["X_umap"]
    assert facts["columns"] == [{"name": "cell_type", "kind": "groups"}, {"name": "n_counts", "kind": "values"}]
    umap = ad.read_h5ad(files / "by_cell.h5ad").obsm["X_umap"]
    np.testing.assert_array_equal(reader.read(grant, "map", map="X_umap").arrays["y"], umap[:, 1])


def test_the_modalities_of_an_h5mu_file(reader: Reader, host: Host, files: Path) -> None:
    grant, data = host.grant("two.h5mu"), ad.read_h5ad(files / "by_cell.h5ad")
    facts = reader.read(grant, "facts").json
    assert [m["name"] for m in facts["maps"]] == ["rna:X_pca", "rna:X_umap", "prot:X_umap"]
    assert (facts["cells"], facts["features"]) == (CELLS, GENES + 2)
    assert {"rna:cell_type", "prot:depth"} <= {column["name"] for column in facts["columns"]}
    np.testing.assert_array_equal(reader.read(grant, "map", map="rna:X_umap").arrays["x"], data.obsm["X_umap"][:, 0])
    np.testing.assert_array_equal(reader.feature(grant, "rna:rna3"), data.X.toarray()[:, 3])
    held = np.arange(CELLS) % 2 == 0
    np.testing.assert_array_equal(reader.read(grant, "map", map="prot:X_umap").arrays["x"], np.where(held, np.arange(CELLS), np.nan))
    row = (CELLS - 2 - np.arange(CELLS)) // 2
    np.testing.assert_array_equal(reader.read(grant, "column", column="prot:depth").arrays["values"], np.where(held, row, np.nan))
    protein = reader.feature(grant, "prot:PROT2")
    np.testing.assert_array_equal(protein, np.where(held, 2 * row + 2, np.nan))
    assert protein.dtype == "f4"
    assert reader.read(grant, "features", text="prot").json == {"names": ["prot:PROT1", "prot:PROT2"]}


def test_the_search_puts_the_best_names_first(reader: Reader, host: Host) -> None:
    for name in ("by_cell.h5ad", "masked.h5ad", "tenx.h5", "study.loom"):
        grant = host.grant(name)
        assert reader.read(grant, "features", text="cd3").json == {"names": ["CD3D", "CD3E", "ACD3"]}
        assert reader.read(grant, "features", text="Gene1").json["names"][:3] == ["GENE1", "GENE10", "GENE11"]
        assert reader.read(grant, "features", text="ensg00001").json == {"names": ["CD3D"]}
        assert reader.read(grant, "features", text="nothing").json == {"names": []}
        assert len(reader.read(grant, "features", text="e").json["names"]) == 50


def test_a_symbol_that_the_mask_takes_away(reader: Reader, host: Host, files: Path) -> None:
    grant, matrix = host.grant("masked.h5ad"), ad.read_h5ad(files / "by_cell.h5ad").X.toarray()
    assert reader.read(grant, "features", text=IDS[NO_SYMBOL]).json == {"names": [IDS[NO_SYMBOL]]}
    assert SYMBOLS[NO_SYMBOL] not in reader.read(grant, "features", text=SYMBOLS[NO_SYMBOL]).json["names"]
    np.testing.assert_array_equal(reader.feature(grant, IDS[NO_SYMBOL]), matrix[:, NO_SYMBOL])


def test_a_symbol_that_two_features_have_shows_their_ids(reader: Reader, host: Host, files: Path) -> None:
    grant, matrix = host.grant("by_cell.h5ad"), ad.read_h5ad(files / "by_cell.h5ad").X.toarray()
    names = reader.read(grant, "features", text="twin").json["names"]
    assert names == ["ENSG00003", "ENSG00004"]
    np.testing.assert_array_equal(reader.feature(grant, names[1]), matrix[:, 4])


@pytest.mark.parametrize(
    "asked",
    [
        {"kind": "map", "map": "X_tsne"},
        {"kind": "map", "map": "../obs/quality"},
        {"kind": "map", "map": "/obsm/X_umap"},
        {"kind": "column", "column": "nothing"},
        {"kind": "column", "column": "cell_type/codes"},
        {"kind": "column", "column": "/obs/quality"},
        {"kind": "feature", "feature": "nothing", "part": 0},
    ],
)
def test_a_name_that_the_file_does_not_have(reader: Reader, host: Host, asked: dict[str, Any]) -> None:
    assert reader.read(host.grant("by_cell.h5ad"), **asked).refusal == (404, "not_found")


def test_a_sample_has_the_same_cells_in_each_read(reader: Reader, host: Host, files: Path) -> None:
    grant, data = host.grant("by_cell.h5ad"), ad.read_h5ad(files / "by_cell.h5ad")
    for limit in (1, 2, 499, CELLS - 1, CELLS):
        rows = [i * CELLS // limit for i in range(limit)]
        answer = reader.read(grant, "map", map="X_umap", limit=limit)
        assert (answer.json["cells"], answer.json["matching"], answer.json["shown"]) == (CELLS, CELLS, limit)
        np.testing.assert_array_equal(answer.arrays["x"], data.obsm["X_umap"][rows, 0])
        np.testing.assert_array_equal(
            reader.read(grant, "column", column="quality", limit=limit).arrays["values"], data.obs["quality"].iloc[rows]
        )
        np.testing.assert_array_equal(reader.feature(grant, "CD3E", limit=limit), data.X.toarray()[rows, 0])


@pytest.mark.parametrize("name", ["by_cell.h5ad", "by_gene.h5ad", "dense.h5ad", "dense_gzip.h5ad"])
def test_a_region_has_each_cell_of_the_rectangle(reader: Reader, host: Host, files: Path, name: str) -> None:
    grant, data = host.grant(name), ad.read_h5ad(files / "by_cell.h5ad")
    x, y = data.obsm["X_umap"].T
    # The edges are the coordinates of two cells, and they are in the region.
    region = {"map": "X_umap", "x": sorted(map(float, x[[3, 9]])), "y": [-1, 1]}
    rows = np.flatnonzero((x >= min(x[3], x[9])) & (x <= max(x[3], x[9])) & (y >= -1) & (y <= 1))
    assert 10 < len(rows) < CELLS / 2
    answer = reader.read(grant, "map", map="X_pca", region=region)
    assert (answer.json["cells"], answer.json["matching"], answer.json["shown"]) == (CELLS, len(rows), len(rows))
    np.testing.assert_array_equal(answer.arrays["x"], data.obsm["X_pca"][rows, 0].astype("f4"))
    np.testing.assert_array_equal(reader.feature(grant, "GENE3", region=region), data.X.toarray()[rows, SYMBOLS.index("GENE3")])
    sampled = [rows[i * len(rows) // 7] for i in range(7)]
    np.testing.assert_array_equal(
        reader.read(grant, "column", column="quality", region=region, limit=7).arrays["values"], data.obs["quality"].iloc[sampled]
    )


def test_a_cell_with_no_place_is_in_no_region(reader: Reader, host: Host) -> None:
    region = {"map": "prot:X_umap", "x": [-1e30, 1e30], "y": [-1e30, 1e30]}
    answer = reader.read(host.grant("two.h5mu"), "map", map="prot:X_umap", region=region)
    assert (answer.json["cells"], answer.json["matching"]) == (CELLS, CELLS // 2)
    np.testing.assert_array_equal(answer.arrays["x"], np.arange(0, CELLS, 2))


def test_the_largest_answers(reader: Reader, host: Host, files: Path) -> None:
    count = 500_001
    with h5py.File(files / "largest.h5ad", "w") as file:
        for table, size in (("obs", count), ("var", 1)):
            file.create_group(table).attrs["_index"] = "names"
            file[table]["names"] = np.zeros(size, "S1")
        file["obsm/X_umap"], file["obs/value"] = np.random.default_rng(1).random((count, 2)), np.arange(count) / 3
    grant = host.grant("largest.h5ad")
    for answer in (reader.read(grant, "map", map="X_umap"), reader.read(grant, "column", column="value")):
        assert answer.json["shown"] == 500_000
        assert 4_000_000 < int(answer.headers["Content-Length"]) < 5_000_000


def test_an_empty_region_and_a_file_with_no_cells(reader: Reader, host: Host) -> None:
    empty = {"map": "X_umap", "x": [100, 101], "y": [0, 1]}
    for name, region in (("by_cell.h5ad", empty), ("no_cells.h5ad", None), ("no_cells.h5ad", empty)):
        grant = host.grant(name)
        facts = reader.read(grant, "facts", region=region)
        assert (facts.status, facts.json["matching"], facts.json["shown"]) == (200, 0, 0)
        for asked in (
            {"kind": "map", "map": "X_umap"},
            {"kind": "column", "column": "cell_type"},
            {"kind": "feature", "feature": "CD3E", "part": 0},
        ):
            answer = reader.read(grant, region=region, **asked)
            assert answer.status == 200
            assert all(len(array) == 0 for array in answer.arrays.values())


def test_the_types_of_the_answer(reader: Reader, host: Host) -> None:
    grant = host.grant("by_cell.h5ad")
    types = {name: reader.read(grant, "column", column=name).arrays["values"].dtype for name in ("n_counts", "quality", "barcode_hash")}
    assert types == {"n_counts": "i4", "quality": "f8", "barcode_hash": "f8"}
    assert reader.read(grant, "map", map="X_pca").arrays["x"].dtype == "f4"
    assert reader.read(grant, "feature", feature="CD3E", part=0).arrays["values"].dtype == "f4"
    assert set(TYPES) == set(reader.read(grant, "column", column="cell_type").json["names"])
