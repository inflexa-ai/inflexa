"""One invented study, in each format and layout that holds cells."""

from pathlib import Path
from typing import Any

import anndata as ad
import h5py
import mudata as md
import numpy as np
import pandas as pd
import scipy.sparse as sp

CELLS, GENES = 700, 60
SYMBOLS = ["CD3E", "CD3D", "ACD3", "TWIN", "TWIN", *(f"GENE{i}" for i in range(GENES - 5))]
IDS = [f"ENSG{i:05d}" for i in range(GENES)]
# In the file with masks, this gene has no symbol.
NO_SYMBOL = 10
TYPES = ["B cell", "T cell", "naïve"]


def plain(names: Any) -> pd.Index:
    """Names that AnnData writes as a plain array of text, and not with a mask."""
    return pd.Index(names, dtype=object)


def study() -> ad.AnnData:
    random = np.random.default_rng(7)
    counts = random.poisson(0.6, (CELLS, GENES)).astype("f4")
    counts[5] = 0
    types = pd.Categorical.from_codes(random.integers(-1, 3, CELLS), plain(TYPES))
    obs = pd.DataFrame(
        {
            "cell_type": types,
            "sample": plain([f"S{i % 3}" for i in range(CELLS)]),
            "doublet": random.random(CELLS) < 0.1,
            "n_counts": counts.sum(axis=1).astype("i4"),
            "quality": random.random(CELLS),
            "barcode_hash": random.integers(0, 2**52, CELLS),
        },
        index=plain([f"cell{i}" for i in range(CELLS)]),
    )
    var = pd.DataFrame({"gene_symbol": plain(SYMBOLS)}, index=plain(IDS))
    data = ad.AnnData(X=sp.csr_matrix(counts), obs=obs, var=var)
    data.obsm["X_pca"] = random.normal(size=(CELLS, 5))
    data.obsm["X_umap"] = random.normal(size=(CELLS, 2)).astype("f4")
    return data


def write_all(folder: Path) -> None:
    data = study()
    counts = data.X.toarray()
    data.write_h5ad(folder / "by_cell.h5ad")
    data.write_h5ad(folder / "by_cell_gzip.h5ad", compression="gzip")
    write(data, folder / "by_gene.h5ad", X=sp.csc_matrix(counts))
    write(data, folder / "dense.h5ad", X=counts)
    write(data, folder / "dense_gzip.h5ad", X=counts, compression="gzip")
    masked = data.copy()
    masked.obs["age"] = pd.array([None if i % 7 == 0 else i for i in range(CELLS)], dtype="Int64")
    masked.obs["treated"] = pd.array([None if i % 5 == 0 else i % 2 == 0 for i in range(CELLS)], dtype="boolean")
    write_masked(masked, folder / "masked.h5ad")
    data[:0].copy().write_h5ad(folder / "no_cells.h5ad")
    write_old(folder / "by_cell.h5ad", folder / "old_categories.h5ad")
    write_mudata(data, folder / "two.h5mu")
    write_loom(data, counts, folder / "study.loom")
    write_tenx(counts, folder / "tenx.h5")


def write(data: ad.AnnData, path: Path, *, X: Any, **settings: Any) -> None:
    other = data.copy()
    other.X = X
    other.write_h5ad(path, **settings)


def write_masked(data: ad.AnnData, path: Path) -> None:
    """The newer layout of text, as values with a mask. AnnData selects the layout by the version of pandas, thus the test writes it."""
    data.write_h5ad(path)
    with h5py.File(path, "r+") as file:
        for name, values in (("obs/_index", list(data.obs_names)), ("var/_index", IDS), ("var/gene_symbol", SYMBOLS)):
            del file[name]
            group = file.create_group(name)
            group.attrs.update({"encoding-type": "nullable-string-array", "encoding-version": "0.1.0", "na-value": "NA"})
            group.create_dataset("values", data=values, dtype=h5py.string_dtype())
            group["mask"] = np.array([name == "var/gene_symbol" and at == NO_SYMBOL for at in range(len(values))])
            group["values"].attrs.update({"encoding-type": "string-array", "encoding-version": "0.2.0"})
            group["mask"].attrs.update({"encoding-type": "array", "encoding-version": "0.2.0"})


def write_old(source: Path, path: Path) -> None:
    """The layout of AnnData 0.7: the codes are the column, and the categories are in a group beside the columns."""
    path.write_bytes(source.read_bytes())
    with h5py.File(path, "r+") as file:
        codes, categories = file["obs/cell_type/codes"][()], file["obs/cell_type/categories"][()]
        del file["obs/cell_type"]
        file["obs/cell_type"] = codes
        file.create_dataset("obs/__categories/cell_type", data=categories, dtype=h5py.string_dtype())


def write_mudata(data: ad.AnnData, path: Path) -> None:
    """The second modality has each second cell, in another order."""
    rna = data.copy()
    rna.var_names = plain([f"rna{i}" for i in range(GENES)])
    del rna.var["gene_symbol"]
    kept = np.arange(0, CELLS, 2)[::-1]
    protein = ad.AnnData(
        X=sp.csr_matrix(np.arange(1, 2 * len(kept) + 1).reshape(-1, 2).astype("f4")),
        obs=pd.DataFrame({"depth": np.arange(len(kept), dtype="i4")}, index=plain(data.obs_names[kept])),
        var=pd.DataFrame(index=plain(["PROT1", "PROT2"])),
    )
    protein.obsm["X_umap"] = np.column_stack([kept, -kept]).astype("f4")
    md.MuData({"rna": rna, "prot": protein}).write_h5mu(path)


def write_loom(data: ad.AnnData, counts: Any, path: Path) -> None:
    text = h5py.string_dtype()
    with h5py.File(path, "w") as file:
        file.create_dataset("matrix", data=counts.T, chunks=(16, 64), compression="gzip")
        cells, features = file.create_group("col_attrs"), file.create_group("row_attrs")
        cells.create_dataset("CellID", data=list(data.obs_names), dtype=text)
        cells.create_dataset("cell_type", data=["" if value != value else value for value in data.obs["cell_type"]], dtype=text)
        cells["n_counts"] = data.obs["n_counts"].to_numpy()
        cells["X_umap"] = data.obsm["X_umap"]
        features.create_dataset("Gene", data=SYMBOLS, dtype=text)
        features.create_dataset("Accession", data=IDS, dtype=text)


def write_tenx(counts: Any, path: Path) -> None:
    matrix = sp.csr_matrix(counts)
    with h5py.File(path, "w") as file:
        group = file.create_group("matrix")
        group["barcodes"] = np.array([f"cell{i}" for i in range(CELLS)], dtype="S")
        group.create_dataset("data", data=matrix.data.astype("i4"), compression="gzip")
        group.create_dataset("indices", data=matrix.indices.astype("i8"), compression="gzip")
        group["indptr"] = matrix.indptr.astype("i8")
        group["shape"] = np.array([GENES, CELLS], dtype="i4")
        group["features/id"] = np.array(IDS, dtype="S")
        group["features/name"] = np.array(SYMBOLS, dtype="S")
