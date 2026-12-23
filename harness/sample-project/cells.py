"""The cells of the study, in each container that holds an annotated matrix."""

from io import BytesIO

import anndata as ad
import h5py
import mudata as md
import numpy as np
import pandas as pd
import scipy.io
import scipy.sparse as sp
import spatialdata
from spatialdata.models import Image2DModel, ShapesModel, TableModel

from images import fluorescence
from project import Project
from study import CELL_TYPES, SAMPLES, Study

GROUP_NOTE = "Color by cell_type: seven groups, and a few cells with no type."


def classic(names: list[str]) -> pd.Index:
    """Names that AnnData writes as a plain array of text. The string type of pandas 3 gives a newer layout, with a mask."""
    return pd.Index(names, dtype=object)


def annotated(study: Study) -> ad.AnnData:
    types = pd.Categorical(np.where(study.known_type, study.cell_type, None), categories=classic(CELL_TYPES))
    obs = pd.DataFrame(
        {
            "sample": pd.Categorical(study.sample, categories=classic(SAMPLES)),
            "cell_type": types,
            "leiden": pd.Categorical(study.leiden.astype(str).astype(object)),
            "n_counts": study.counts.sum(axis=1).astype(np.int32),
            "quality": study.quality,
        },
        index=classic(study.cell_names),
    )
    var = pd.DataFrame({"gene_id": classic([gene.id for gene in study.genes])}, index=classic([gene.symbol for gene in study.genes]))
    data = ad.AnnData(X=sp.csr_matrix(study.counts.astype(np.float32)), obs=obs, var=var)
    # A viewer must select the UMAP by its name, thus the PCA comes first.
    data.obsm["X_pca"] = study.pca
    data.obsm["X_umap"] = study.umap
    data.obsm["spatial"] = study.position
    return data


def by_id(data: ad.AnnData) -> ad.AnnData:
    """The same cells with the Ensembl-like IDs as names, the matrix by column, and the newer layout of the text."""
    other = data.copy()
    other.obs.index = other.obs.index.astype("str")
    other.var = pd.DataFrame({"gene_symbol": data.var_names.astype("str")}, index=pd.Index(data.var["gene_id"], dtype="str", name=None))
    other.X = data.X.tocsc()
    return other


def facts(data: ad.AnnData, layout: str) -> dict:
    gene = int(np.argmax(data.X[0].toarray())) if data.n_obs else 0
    return {
        "cells": data.n_obs,
        "features": data.n_vars,
        "maps": {name: list(data.obsm[name].shape) for name in data.obsm},
        "matrix": layout,
        **({"value": {"cell": data.obs_names[0], "feature": data.var_names[gene], "is": float(data.X[0, gene])}} if data.n_obs else {}),
        **({"cellsWithNoType": int(data.obs["cell_type"].isna().sum())} if "cell_type" in data.obs else {}),
    }


def write_tenx_h5(project: Project, study: Study) -> None:
    matrix = sp.csc_matrix(study.counts.T)
    name = "cells/study_filtered_feature_bc_matrix.h5"
    with h5py.File(project.path(name), "w") as file:
        file.attrs["filetype"] = "matrix"
        file.attrs["version"] = 2
        group = file.create_group("matrix")

        def text(values):
            return np.array(values, dtype="S")

        group["barcodes"] = text(study.cell_names)
        group.create_dataset("data", data=matrix.data.astype(np.int32), compression="gzip")
        group.create_dataset("indices", data=matrix.indices.astype(np.int64), compression="gzip")
        group.create_dataset("indptr", data=matrix.indptr.astype(np.int64), compression="gzip")
        group["shape"] = np.array(matrix.shape, dtype=np.int32)
        features = group.create_group("features")
        features["_all_tag_keys"] = text(["genome"])
        features["feature_type"] = text(["Gene Expression"] * len(study.genes))
        features["genome"] = text(["synthetic"] * len(study.genes))
        features["id"] = text([gene.id for gene in study.genes])
        features["name"] = text([gene.symbol for gene in study.genes])
    project.add(
        name,
        "10x-h5",
        "cell-map",
        "The counts of the 600 cells and no map: the viewer says that the file has no map.",
        expect={"cells": 600, "features": 120, "maps": {}, "total": int(study.counts.sum())},
    )


def write_tenx_folders(project: Project, study: Study) -> None:
    for sample in SAMPLES:
        rows = study.sample == sample
        matrix = sp.coo_matrix(study.counts[rows].T)
        order = np.lexsort((matrix.row, matrix.col))
        matrix = sp.coo_matrix((matrix.data[order], (matrix.row[order], matrix.col[order])), shape=matrix.shape)
        buffer = BytesIO()
        scipy.io.mmwrite(buffer, matrix, field="integer", symmetry="general")
        folder = f"cells/10x/{sample}"
        project.gzip(f"{folder}/matrix.mtx.gz", buffer.getvalue())
        barcodes = [barcode for barcode, held in zip(study.barcodes, rows, strict=True) if held]
        project.gzip(f"{folder}/barcodes.tsv.gz", "".join(f"{barcode}\n" for barcode in barcodes).encode())
        project.gzip(f"{folder}/features.tsv.gz", "".join(f"{gene.id}\t{gene.symbol}\tGene Expression\n" for gene in study.genes).encode())
        roles = {f"{folder}/matrix.mtx.gz": "data", f"{folder}/barcodes.tsv.gz": "barcodes", f"{folder}/features.tsv.gz": "features"}
        project.add(
            folder,
            "10x-mtx",
            "cell-map",
            f"The 100 cells of the sample {sample} and no map: the viewer says that the dataset has no map.",
            parts=roles,
            dataset="10x",
            group="matrices",
            expect={"cells": 100, "features": 120, "maps": {}, "total": int(study.counts[rows].sum())},
        )


def write_loom(project: Project, study: Study, data: ad.AnnData) -> None:
    name = "cells/study.loom"
    with h5py.File(project.path(name), "w") as file:
        file.create_dataset("matrix", data=study.counts.T.astype(np.float32), chunks=(64, 64), compression="gzip", fletcher32=False)
        for group in ("layers", "row_graphs", "col_graphs"):
            file.create_group(group)
        text = h5py.string_dtype("utf-8")
        attrs = file.create_group("attrs")
        attrs.create_dataset("LOOM_SPEC_VERSION", data="3.0.0", dtype=text)
        attrs.create_dataset("title", data="The invented study", dtype=text)
        columns = file.create_group("col_attrs")
        columns.create_dataset("CellID", data=study.cell_names, dtype=text)
        columns.create_dataset("sample", data=study.sample.tolist(), dtype=text)
        columns.create_dataset("cell_type", data=["" if value is None or value != value else value for value in data.obs["cell_type"]], dtype=text)
        columns["X_umap"] = study.umap
        rows = file.create_group("row_attrs")
        rows.create_dataset("Gene", data=[gene.symbol for gene in study.genes], dtype=text)
        rows.create_dataset("Accession", data=[gene.id for gene in study.genes], dtype=text)
    project.add(
        name,
        "loom",
        "cell-map",
        group="study",
        see=f"One map of 600 cells. {GROUP_NOTE}",
        expect={"cells": 600, "features": 120, "maps": {"X_umap": [600, 2]}, "total": int(study.counts.sum())},
    )


def write_h5mu(project: Project, study: Study, data: ad.AnnData) -> None:
    protein = ad.AnnData(
        X=sp.csr_matrix(study.protein.astype(np.float32)),
        obs=pd.DataFrame(index=classic(study.cell_names)),
        var=pd.DataFrame(index=classic([f"PROT{i + 1}" for i in range(5)])),
    )
    protein.obsm["X_umap"] = study.umap[:, ::-1].copy()
    rna = data.copy()
    del rna.obsm["X_pca"], rna.obsm["spatial"]
    name = "cells/two modalities.h5mu"
    md.MuData({"rna": rna, "prot": protein}).write_h5mu(project.path(name))
    project.add(
        name, "h5mu", "cell-map", "Two modalities, rna and prot, each with a map of its own.", expect={"cells": 600, "modalities": {"rna": 120, "prot": 5}}
    )


def write_spatialdata(project: Project, study: Study, data: ad.AnnData) -> None:
    rows = study.sample == "S01"
    image = Image2DModel.parse(fluorescence(study), dims=("c", "y", "x"), c_coords=["DAPI", "PanCK", "CD45"], chunks=(3, 512, 512))
    cells = ShapesModel.parse(study.position[rows], geometry=0, radius=12)
    table = data[rows].copy()
    del table.obsm["X_pca"]
    table.obs["region"] = pd.Categorical(["cells"] * table.n_obs)
    table.obs["cell"] = np.arange(table.n_obs)
    table = TableModel.parse(table, region="cells", region_key="region", instance_key="cell")
    name = "cells/S01_spatial.zarr"
    spatialdata.SpatialData(images={"tissue": image}, shapes={"cells": cells}, tables={"table": table}).write(project.path(name))
    project.add(
        name,
        "spatialdata-zarr",
        "cell-map",
        "The 100 cells of the sample S01 at their place in the tissue. The image of the store opens as image tiles.",
        dataset="zarr",
        expect={"cells": 100, "features": 120, "zarrFormat": 3, "image": [3, 1024, 1024]},
    )


def write_cells(project: Project, study: Study) -> None:
    data = annotated(study)
    columns = by_id(data)

    data.write_h5ad(project.path("cells/study.h5ad"), compression="gzip")
    project.add(
        "cells/study.h5ad", "h5ad", "cell-map", group="study", see=f"Seven separate clouds of cells on the UMAP. {GROUP_NOTE}", expect=facts(data, "csr")
    )
    columns.write_h5ad(project.path("cells/study_by_gene_id.h5ad"), compression="gzip")
    project.add(
        "cells/study_by_gene_id.h5ad",
        "h5ad",
        "cell-map",
        "The same cells. The names of the genes are IDs, and a search finds a gene by its symbol too.",
        expect=facts(columns, "csc"),
    )
    none = data[:0].copy()
    none.write_h5ad(project.path("cells/no_cells.h5ad"), compression="gzip")
    project.add("cells/no_cells.h5ad", "h5ad", "cell-map", "The viewer says that the file holds no cells.", expect=facts(none, "csr"))

    for version, name in ((3, "cells/study.zarr"), (2, "cells/study_v2.zarr")):
        with ad.settings.override(zarr_write_format=version, auto_shard_zarr_v3=False):
            data.write_zarr(project.path(name))
        project.add(
            name,
            "anndata-zarr",
            "cell-map",
            group="study" if version == 3 else None,
            see=f"The same map as cells/study.h5ad, from a Zarr store of the format {version}.",
            dataset="zarr",
            expect={**facts(data, "csr"), "zarrFormat": version},
        )

    write_h5mu(project, study, data)
    write_loom(project, study, data)
    write_tenx_h5(project, study)
    write_tenx_folders(project, study)
    write_spatialdata(project, study, data)

    project.cut("cells/broken/cut.h5ad", "cells/study.h5ad")
    project.add("cells/broken/cut.h5ad", "h5ad", "cell-map", "The viewer says that it cannot read the file, and it offers the download.", state="cut")
    with h5py.File(project.path("cells/broken/other_layout.h5ad"), "w") as file:
        file["measurements/values"] = np.arange(12).reshape(3, 4)
    project.add(
        "cells/broken/other_layout.h5ad",
        "h5ad",
        "cell-map",
        "The viewer says that it does not know the layout: the file is HDF5 and holds no annotated matrix.",
        state="refused",
    )
