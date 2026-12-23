#!/usr/bin/env -S uv run --script
# /// script
# requires-python = "==3.12.*"
# dependencies = [
#     "biopython", "czifile", "dendropy", "gemmi", "h5py", "hictkpy", "ihm", "imagecodecs", "imzy", "loompy",
#     "lxml", "msgpack", "numpy", "openslide-bin", "openslide-python", "oxbow", "pandas", "pillow", "polars", "pymzml",
#     "pybigwig", "pypdf", "pyreadr", "pysam", "pyteomics", "python-calamine", "pyyaml", "scanpy", "scikit-bio", "simpleitk", "pyturso", "tensorstore",
#     "wsidicom",
# ]
# ///
"""Open each file of the sample project with a reader that did not write it, and compare the numbers with the manifest.

    bun run sample:check

Each cut file and each unknown layout must fail with the error of REFUSALS. The commands tar and unzip (Info-ZIP) read the
archives. samtools reads the CRAM file, and the library of samtools also wrote it. Thus its reads are compared with the BAM
file of the same sample, which a different reader opens.
"""

import argparse
import ast
import contextlib
import gzip
import hashlib
import io
import json
import math
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

import gemmi
import h5py
import hictkpy
import imagecodecs
import numpy as np
import openslide
import oxbow
import polars as pl
import pyreadr
import scanpy
import SimpleITK as sitk
import tensorstore as ts
import yaml
from Bio import SeqIO
from lxml import etree, html
from PIL import Image
from scipy.sparse import csr_matrix

# The part of the error that proves the reason. A missing file or a missing decoder must not count as a refusal.
REFUSALS = {
    "alignments/broken/cut.bam": "failed to fill whole buffer",
    "cells/broken/cut.h5ad": "truncated file",
    "cells/broken/other_layout.h5ad": "can't locate attribute: 'encoding-type'",
    "hard cases/really_a_picture.csv": "invalid utf-8 sequence",
    # The tag 270 is the description. It lies in the half that is cut off.
    "images/broken/cut.ome.tiff": "KeyError: 270",
    "images/broken/float_volume.tif": "OpenSlideUnsupportedFormatError",
    "radiology/broken/cut.nii.gz": "Compressed file ended before the end-of-stream marker",
    "spectra/broken/cut.mzML": "no element found",
}


def table(frame: pl.DataFrame) -> dict:
    return {"rows": frame.height, "columns": frame.columns}


def csv(path: Path, separator: str = ",", **options) -> pl.DataFrame:
    return pl.read_csv(path, separator=separator, encoding="utf8", **options)


def tsv(path: Path, _) -> dict:
    frame = csv(path, "\t")
    return {**table(frame), "total": int(frame.drop("gene").sum_horizontal().sum())}


def ranked(frame: pl.DataFrame) -> dict:
    return {**table(frame), "first": frame["symbol"][0]}


def xlsx(path: Path, _) -> dict:
    from python_calamine import CalamineWorkbook

    book = CalamineWorkbook.from_path(path)
    return {"sheets": {name: len(book.get_sheet_by_name(name).to_python()) for name in book.sheet_names}}


def matrix_facts(read, layout: str, shape: tuple[int, int], cells, features, codes, maps: dict) -> dict:
    """The facts of an annotated matrix from the arrays of its layout. `read` gives an array by its path."""
    facts = {"cells": shape[0], "features": shape[1], "maps": maps, "matrix": layout}
    if shape[0] == 0:
        return {**facts, "cellsWithNoType": 0}
    data, indices, indptr = (read(f"X/{name}") for name in ("data", "indices", "indptr"))
    first = np.zeros(shape[1])
    if layout == "csr":
        first[indices[: indptr[1]]] = data[: indptr[1]]
    else:
        for column in range(shape[1]):
            held = slice(indptr[column], indptr[column + 1])
            first[column] = data[held][indices[held] == 0].sum()
    gene = int(first.argmax())
    value = {"cell": cells[0], "feature": features[gene], "is": float(first[gene])}
    return {**facts, "value": value, "cellsWithNoType": int((codes == -1).sum())}


def hdf5_text(item) -> np.ndarray:
    """An array of text, which is a group with a mask in the newer layout."""
    return (item["values"] if isinstance(item, h5py.Group) else item).asstr()[()]


def h5ad(path: Path, _) -> dict:
    with h5py.File(path) as file:
        if file.attrs["encoding-type"] != "anndata":
            raise ValueError("no annotated matrix")
        names = {axis: hdf5_text(file[axis][file[axis].attrs["_index"]]) for axis in ("obs", "var")}
        maps = {name: list(file["obsm"][name].shape) for name in file["obsm"]}
        layout = file["X"].attrs["encoding-type"].removesuffix("_matrix")
        return matrix_facts(
            lambda name: file[name][()], layout, tuple(file["X"].attrs["shape"].tolist()), names["obs"], names["var"], file["obs/cell_type/codes"][()], maps
        )


def h5mu(path: Path, _) -> dict:
    with h5py.File(path) as file:
        if any("X_umap" not in part["obsm"] for part in file["mod"].values()):
            raise ValueError("a modality has no map")
        order = [name for name in file["mod"].attrs["mod-order"]]
        return {
            "cells": len(hdf5_text(file["obs"][file["obs"].attrs["_index"]])),
            "modalities": {name: int(file["mod"][name]["X"].attrs["shape"][1]) for name in order},
        }


def loom(path: Path, _) -> dict:
    import loompy

    with loompy.connect(str(path), mode="r") as file:
        return {"cells": file.shape[1], "features": file.shape[0], "maps": {"X_umap": list(file.ca["X_umap"].shape)}, "total": int(file[:, :].sum())}


def tenx(data) -> dict:
    return {"cells": data.n_obs, "features": data.n_vars, "maps": {}, "total": int(data.X.sum())}


def tenx_folder(path: Path, _) -> dict:
    data = scanpy.read_10x_mtx(path)
    with h5py.File(path.parents[1] / "study.h5ad") as file:
        matrix = csr_matrix(tuple(file["X"][name][()] for name in ("data", "indices", "indptr")), shape=file["X"].attrs["shape"])
        rows = [name.startswith(f"{path.name}_") for name in hdf5_text(file["obs"][file["obs"].attrs["_index"]])]
    if (matrix[np.array(rows)] != data.X).nnz:
        raise ValueError("the counts differ from the counts of cells/study.h5ad")
    return tenx(data)


def zarr_array(folder: Path) -> np.ndarray:
    driver = "zarr3" if (folder / "zarr.json").exists() else "zarr"
    return ts.open({"driver": driver, "kvstore": {"driver": "file", "path": f"{folder}/"}}, open=True).result().read().result()


def zarr_attributes(folder: Path) -> tuple[int, dict]:
    if (folder / "zarr.json").exists():
        meta = json.loads((folder / "zarr.json").read_text())
        return meta["zarr_format"], meta["attributes"]
    return json.loads((folder / ".zgroup").read_text())["zarr_format"], json.loads((folder / ".zattrs").read_text())


def zarr_text(folder: Path) -> list[str]:
    """An array of text in one chunk. TensorStore reads no text of variable length."""
    if (folder / "zarr.json").exists():
        meta = json.loads((folder / "zarr.json").read_text())
        layout = (
            [codec["name"] for codec in meta["codecs"]],
            meta["chunk_grid"]["configuration"]["chunk_shape"],
            meta["data_type"],
            meta["chunk_key_encoding"]["name"],
        )
        known, data = (["vlen-utf8", "zstd"], meta["shape"], "string", "default"), imagecodecs.zstd_decode((folder / "c/0").read_bytes())
    else:
        meta = json.loads((folder / ".zarray").read_text())
        layout = [*(part["id"] for part in meta["filters"]), meta["compressor"]["id"]], meta["chunks"], meta["dtype"]
        known, data = (["vlen-utf8", "blosc"], meta["shape"], "|O"), imagecodecs.blosc_decode((folder / "0").read_bytes())
    count = int.from_bytes(data[:4], "little")
    if layout != known or [count] != meta["shape"]:
        raise ValueError(f"the text has another layout: {layout}, {count} items")
    texts, at = [], 4
    for _ in range(count):
        end = at + 4 + int.from_bytes(data[at : at + 4], "little")
        texts.append(data[at + 4 : end].decode())
        at = end
    if at != len(data):
        raise ValueError("the text does not end with its chunk")
    return texts


def anndata_zarr(path: Path, _) -> dict:
    version, attributes = zarr_attributes(path)
    if attributes["encoding-type"] != "anndata":
        raise ValueError("no annotated matrix")
    _, matrix = zarr_attributes(path / "X")
    maps = {name: list(zarr_array(path / "obsm" / name).shape) for name in ("X_pca", "X_umap", "spatial")}
    names = {axis: zarr_text(path / axis / zarr_attributes(path / axis)[1]["_index"]) for axis in ("obs", "var")}
    codes = zarr_array(path / "obs/cell_type/codes")
    facts = matrix_facts(lambda name: zarr_array(path / name), "csr", tuple(matrix["shape"]), names["obs"], names["var"], codes, maps)
    return {**facts, "zarrFormat": version}


def spatialdata(path: Path, _) -> dict:
    version, attributes = zarr_attributes(path)
    if "spatialdata_attrs" not in attributes:
        raise ValueError("no store of SpatialData")
    _, matrix = zarr_attributes(path / "tables/table/X")
    _, image = zarr_attributes(path / "images/tissue")
    first = image["ome"]["multiscales"][0]["datasets"][0]["path"]
    return {"cells": matrix["shape"][0], "features": matrix["shape"][1], "zarrFormat": version, "image": list(zarr_array(path / "images/tissue" / first).shape)}


class Tracks:
    """Each track with the count of its records in the locus of the study."""

    def __init__(self, root: Path, study: dict):
        self.root = root
        self.contigs = study["contigs"]
        self.locus = study["locus"]
        self.contig, span = self.locus.split(":")
        self.start, self.end = (int(value) for value in span.split("-"))

    def inside(self, frame, contig: str, start: str, end: str) -> int:
        return int(((frame[contig].astype(str) == self.contig) & (frame[start] <= self.end) & (frame[end] >= self.start)).sum())

    def bam(self, path: Path, entry: dict) -> dict:
        reads = {"reads": len(oxbow.from_bam(path).pd())}
        if entry.get("missing"):
            return reads
        return {**reads, "readsInLocus": len(oxbow.from_bam(path, regions=self.locus, index=f"{path}.bai").pd())}

    def cram(self, path: Path, entry: dict) -> dict:
        # The CRAM reader of oxbow 0.8.4 ends the process.
        import pysam

        with pysam.AlignmentFile(path, reference_filename=str(self.root / entry["reference"])) as file:
            reads = [(*read.to_string().split("\t")[:11], read.get_tag("RG")) for read in file]
            near = sum(1 for _ in file.fetch(region=self.locus))
        other = oxbow.from_bam(self.root / f"alignments/{path.stem}.bam", tag_defs=[("RG", "Z")]).pd()
        columns = ["qname", "flag", "rname", "pos", "mapq", "cigar", "rnext", "pnext", "tlen", "seq", "qual"]
        # SAM writes = for a mate on the same contig.
        other["rnext"] = other["rnext"].astype(str).where(other["rnext"].astype(str) != other["rname"].astype(str), "=")
        other["group"] = [tags["RG"] for tags in other["tags"]]
        if reads != list(other[[*columns, "group"]].astype(str).itertuples(index=False, name=None)):
            raise ValueError("the reads differ from the reads of the BAM file")
        return {"reads": len(reads), "readsInLocus": near}

    def vcf(self, path: Path, _) -> dict:
        whole = oxbow.from_vcf(path, compression="bgzf")
        near = oxbow.from_vcf(path, compression="bgzf", regions=self.locus, index=f"{path}.tbi").pd()
        return {"variants": len(whole.pd()), "samples": len(whole.samples), "variantsInLocus": len(near)}

    def bcf(self, path: Path, _) -> dict:
        whole = oxbow.from_bcf(path)
        near = oxbow.from_bcf(path, regions=self.locus, index=f"{path}.csi").pd()
        return {"variants": len(whole.pd()), "samples": len(whole.samples), "variantsInLocus": len(near)}

    def bed(self, path: Path, _) -> dict:
        frame = csv(path, "\t", has_header=False).to_pandas()
        frame["column_1"] += 1
        return {"records": len(frame), "recordsInLocus": self.inside(frame, "column_0", "column_1", "column_2")}

    def bigbed(self, path: Path, _) -> dict:
        return {"records": len(oxbow.from_bigbed(path).pd()), "recordsInLocus": len(oxbow.from_bigbed(path, regions=self.locus).pd())}

    def bigwig(self, path: Path, _) -> dict:
        import pyBigWig

        with contextlib.closing(pyBigWig.open(str(path))) as file:
            return {"contigs": file.chroms(), "maxInLocus": file.stats(self.contig, self.start - 1, self.end, type="max", exact=True)[0]}

    def genes(self, reader):
        def read(path: Path, _) -> dict:
            frame = reader(path, compression=None).pd()
            frame = frame[frame["type"] == "gene"]
            return {"genes": len(frame), "genesInLocus": self.inside(frame, "seqid", "start", "end")}

        return read


def mcool(path: Path, _) -> dict:
    file = hictkpy.MultiResFile(path)
    resolutions = [int(value) for value in file.resolutions()]
    totals = {int(file[value].fetch().sum()) for value in resolutions}
    if len(totals) != 1:
        raise ValueError(f"the resolutions hold different counts: {totals}")
    return {"resolutions": resolutions, "contacts": totals.pop()}


def ome_tiff(path: Path, _) -> dict:
    with Image.open(path) as image:
        root = etree.fromstring(image.tag_v2[270].encode())
        pixels = root.find(".//{*}Pixels")
        channels = [channel.get("Name") for channel in pixels.findall("{*}Channel")]
        shapes = [[len(channels), image.height, image.width]] + [[len(channels), child.height, child.width] for child in image.get_child_images()]
        highest = []
        for page in range(image.n_frames):
            image.seek(page)
            highest.append(int(np.asarray(image).max()))
        return {"shapes": shapes, "channels": channels, "micronsPerPixel": float(pixels.get("PhysicalSizeX")), "max": highest}


def ome_zarr(path: Path, _) -> dict:
    version, attributes = zarr_attributes(path)
    ome = attributes["ome"]
    levels = ome["multiscales"][0]["datasets"]
    arrays = [zarr_array(path / level["path"]) for level in levels]
    scale = levels[0]["coordinateTransformations"][0]["scale"]
    return {
        "shapes": [list(array.shape) for array in arrays],
        "channels": [channel["label"] for channel in ome["omero"]["channels"]],
        "micronsPerPixel": scale[-1],
        "max": [int(plane.max()) for plane in arrays[0]],
        "omeVersion": ome["version"],
        "zarrFormat": version,
    }


def slide(path: Path, _) -> dict:
    with openslide.OpenSlide(path) as file:
        if file.level_count < 2:
            raise ValueError("no pyramid")
        middle = file.read_region((256, 256), 0, (512, 512)).convert("RGB")
        if np.asarray(middle).std() < 5:
            raise ValueError("the picture is flat")
        microns = file.properties.get(openslide.PROPERTY_NAME_MPP_X)
        return {"levels": [list(size) for size in file.level_dimensions], "micronsPerPixel": float(microns) if microns else None}


def dicom_wsi(path: Path, entry: dict) -> dict:
    from wsidicom import WsiDicom

    with WsiDicom.open(path) as file:
        sizes = [[level.size.width, level.size.height] for level in file.pyramids[0]]
        file.read_region((0, 0), 0, (300, 300))
    if sizes != slide(path / "level_0.dcm", entry)["levels"]:
        raise ValueError("OpenSlide and wsidicom give different levels")
    return {"levels": sizes}


def czi(path: Path, _) -> dict:
    import czifile

    pixels = np.squeeze(czifile.imread(path))
    return {"width": pixels.shape[1], "height": pixels.shape[0]}


def volume(image: sitk.Image) -> dict:
    columns, rows, slices = image.GetSize()
    values = sitk.GetArrayViewFromImage(image)
    return {
        "slices": slices,
        "rows": rows,
        "columns": columns,
        "spacing": [round(value, 4) for value in image.GetSpacing()[::-1]],
        "min": int(values.min()),
        "max": int(values.max()),
        "origin": image.GetOrigin(),
        "values": np.array(values),
    }


def dicom_series(path: Path, entry: dict) -> dict:
    names = sitk.ImageSeriesReader.GetGDCMSeriesFileNames(str(path))
    facts = volume(sitk.ReadImage(names))
    if "window" in entry["expect"]:
        header = sitk.ReadImage(names[0])
        facts["window"] = [float(header.GetMetaData(tag)) for tag in ("0028|1050", "0028|1051")]
    return facts


def same_volume(path: Path, entry: dict) -> dict:
    if path.suffix == ".gz":
        # SimpleITK accepts a cut file and fills the rest with zeros.
        gzip.decompress(path.read_bytes())
    facts, series = volume(sitk.ReadImage(path)), dicom_series(path.parent / "ct", {"expect": {}})
    if not np.array_equal(facts["values"], series["values"]) or not np.allclose(facts["origin"], series["origin"]):
        raise ValueError("the volume is not at the place of radiology/ct")
    return facts


def scans(spectra) -> dict:
    """`spectra` gives the level and the mass of the precursor of each scan."""
    held = list(spectra)
    levels = [level for level, _ in held]
    return {"scans": len(held), "ms1": levels.count(1), "ms2": levels.count(2), "firstPrecursor": next(mass for level, mass in held if level == 2)}


def mzml(path: Path, _) -> dict:
    import pymzml

    return scans((spectrum.ms_level, spectrum.selected_precursors[0]["mz"] if spectrum.ms_level == 2 else None) for spectrum in pymzml.run.Reader(str(path)))


def mzxml(path: Path, _) -> dict:
    from pyteomics import mzxml as reader

    with reader.read(str(path)) as file:
        return scans((scan["msLevel"], scan["precursorMz"][0]["precursorMz"] if scan["msLevel"] == 2 else None) for scan in file)


def mgf(path: Path, _) -> dict:
    from pyteomics import mgf as reader

    with reader.read(str(path)) as file:
        held = [spectrum["params"]["pepmass"][0] for spectrum in file]
    return {"scans": len(held), "firstPrecursor": held[0]}


def mztab(path: Path, _) -> dict:
    from pyteomics.mztab import MzTab

    return {"psms": len(MzTab(str(path)).spectrum_match_table)}


def imzml(path: Path, _) -> dict:
    import imzy

    reader = imzy.get_reader(path)
    held = {(int(x), int(y)): reader.get_spectrum(i) for i, (x, y) in enumerate(zip(reader.x_coordinates, reader.y_coordinates, strict=True))}

    def at(x, y):
        return float(held[x, y][1][np.abs(held[x, y][0] - 760.5851).argmin()])

    return {"pixels": [max(x for x, _ in held), max(y for _, y in held)], "spectra": len(held), "center": at(6, 6), "corner": at(1, 1)}


def fastq(path: Path, _) -> dict:
    with gzip.open(path, "rt") as file:
        lengths = [len(record) for record in SeqIO.parse(file, "fastq")]
    return {"reads": len(lengths), "length": lengths[0] if len(set(lengths)) == 1 else lengths}


def genbank(path: Path, _) -> dict:
    import skbio

    record = skbio.io.read(str(path), format="genbank", into=skbio.DNA)
    intervals = list(record.interval_metadata.query())
    proteins = [interval.metadata["translation"].strip('"').replace(" ", "") for interval in intervals if "translation" in interval.metadata]
    # The first interval is the source of the record in some versions of the reader.
    return {"length": len(record), "features": sum(interval.metadata["type"] != "source" for interval in intervals), "protein": proteins[0]}


def tree(schema: str):
    def read(path: Path, _) -> dict:
        import dendropy

        held = dendropy.Tree.get(path=str(path), schema=schema, preserve_underscores=True)
        return {"tips": sorted(leaf.taxon.label for leaf in held.leaf_node_iter()), "length": round(held.length(), 6)}

    return read


def biom(path: Path, _) -> dict:
    held = json.loads(path.read_text())
    return {
        "taxa": len(held["rows"]),
        "samples": len(held["columns"]),
        "total": int(sum(cell[2] for cell in held["data"]) if held["matrix_type"] == "sparse" else np.sum(held["data"])),
    }


def structure(path: Path, _) -> dict:
    held = gemmi.read_structure(str(path))
    held.setup_entities()
    chain = held[0][0]
    return {
        "atoms": held[0].count_atom_sites(),
        "residues": len(chain),
        "chains": [part.name for part in held[0]],
        "sequence": gemmi.one_letter_code([residue.name for residue in chain]),
    }


def bcif(path: Path, entry: dict) -> dict:
    import ihm.format_bcif

    class Atoms:
        not_in_file = omitted = None
        unknown = "?"
        keys = ("label_comp_id", "label_asym_id", "label_seq_id")

        def __init__(self):
            self.rows = []

        def __call__(self, label_comp_id, label_asym_id, label_seq_id):
            self.rows.append((str(label_asym_id), int(label_seq_id), label_comp_id))

        def end_save_frame(self):
            pass

    atoms = Atoms()
    with open(path, "rb") as file:
        ihm.format_bcif.BinaryCifReader(file, {"_atom_site": atoms}).read_file()
    residues = list(dict.fromkeys(atoms.rows))
    return {
        "atoms": len(atoms.rows),
        "residues": len(residues),
        "chains": sorted({chain for chain, _, _ in residues}),
        "sequence": gemmi.one_letter_code([name for _, _, name in residues]),
    }


def picture(decode):
    def read(path: Path, _) -> dict:
        pixels = decode(path.read_bytes())
        return {"width": pixels.shape[1], "height": pixels.shape[0]}

    return read


def pdf(path: Path, _) -> dict:
    import pypdf

    pages = pypdf.PdfReader(path).pages
    return {"pages": len(pages), "text": pages[0].extract_text().splitlines()[0]}


def sqlite(path: Path, _) -> dict:
    import turso

    cursor = turso.connect(str(path)).cursor()
    names = [name for (name,) in cursor.execute("SELECT name FROM sqlite_schema WHERE type = 'table'").fetchall()]
    return {"tables": {name: cursor.execute(f"SELECT count(*) FROM {quoted(name)}").fetchone()[0] for name in names}}


def quoted(name: str) -> str:
    return '"' + name.replace('"', '""') + '"'


def zipped(path: Path, _) -> dict:
    subprocess.run(["unzip", "-tqq", str(path)], capture_output=True, check=True)
    listed = subprocess.run(["unzip", "-Z1", str(path)], capture_output=True, check=True, text=True)
    return {"files": sorted(listed.stdout.splitlines())}


def tarred(path: Path, _) -> dict:
    listed = subprocess.run(["tar", "-tzf", str(path)], capture_output=True, check=True, text=True)
    return {"files": sorted(listed.stdout.splitlines())}


def fasta(path: Path, entry: dict) -> dict:
    sequences = {record.id: str(record.seq) for record in SeqIO.parse(path, "fasta")}
    if any(member["role"] == "index" for member in entry["members"]):
        lengths = [(line.split("\t")[0], int(line.split("\t")[1])) for line in Path(f"{path}.fai").read_text().splitlines()]
        if lengths != [(name, len(sequence)) for name, sequence in sequences.items()]:
            raise ValueError(f"the index gives other lengths: {lengths}")
        for name, sequence in sequences.items():
            part = oxbow.from_fasta(path, compression=None, regions=f"{name}:101-200", index=f"{path}.fai").pd()["sequence"][0]
            if part != sequence[100:200]:
                raise ValueError(f"the index gives another place of {name}")
    return {"sequences": {name: len(sequence) for name, sequence in sequences.items()}}


def page(path: Path, _) -> dict:
    entry = path / "index.html" if path.is_dir() else path
    held = html.parse(str(entry)).getroot()
    if held.find(".//h1") is None:
        raise ValueError("the page has no title")
    if path.is_dir():
        for address in [*held.xpath("//@src"), *held.xpath("//link/@href")]:
            (path / address).read_bytes()
    return {}


def text(path: Path, _) -> dict:
    if not path.read_text(encoding="utf-8").strip():
        raise ValueError("the file has no text")
    return {}


def gmt(path: Path, _) -> dict:
    return {"sets": {name: len(genes) for name, _, *genes in (line.split("\t") for line in path.read_text().splitlines())}}


def r_table(path: Path, _) -> dict:
    (frame,) = pyreadr.read_r(str(path)).values()
    return {"rows": len(frame), "columns": list(frame.columns)}


def svg(path: Path, _) -> dict:
    if etree.parse(str(path)).getroot().tag != "{http://www.w3.org/2000/svg}svg":
        raise ValueError("no SVG")
    return {}


def python(path: Path, _) -> dict:
    ast.parse(path.read_text())
    return {}


def readers(tracks: Tracks) -> dict:
    return {
        "csv": lambda path, _: table(csv(path)),
        "tsv": tsv,
        "parquet": lambda path, _: ranked(pl.read_parquet(path)),
        "feather": lambda path, _: ranked(pl.read_ipc(path)),
        "arrow": lambda path, _: ranked(pl.read_ipc(path)),
        "xlsx": xlsx,
        "maf": lambda path, _: table(csv(path, "\t", comment_prefix="#")),
        "gmt": gmt,
        "mztab": mztab,
        "h5ad": h5ad,
        "h5mu": h5mu,
        "loom": loom,
        "10x-h5": lambda path, _: tenx(scanpy.read_10x_h5(path)),
        "10x-mtx": tenx_folder,
        "anndata-zarr": anndata_zarr,
        "spatialdata-zarr": spatialdata,
        "bam": tracks.bam,
        "cram": tracks.cram,
        "vcf": tracks.vcf,
        "bcf": tracks.bcf,
        "bed": tracks.bed,
        "narrowpeak": tracks.bed,
        "bigbed": tracks.bigbed,
        "bigwig": tracks.bigwig,
        "gtf": tracks.genes(oxbow.from_gtf),
        "gff3": tracks.genes(oxbow.from_gff),
        "mcool": mcool,
        "ome-tiff": ome_tiff,
        "tiled-tiff": slide,
        "svs": slide,
        "ome-zarr": ome_zarr,
        "dicom-wsi": dicom_wsi,
        "czi": czi,
        "dicom-series": dicom_series,
        "nifti": same_volume,
        "nrrd": same_volume,
        "mzml": mzml,
        "mzxml": mzxml,
        "mgf": mgf,
        "imzml": imzml,
        "fasta": fasta,
        "fastq": fastq,
        "genbank": genbank,
        "newick": tree("newick"),
        "nexus": tree("nexus"),
        "biom": biom,
        "pdb": structure,
        "mmcif": structure,
        "bcif": bcif,
        "png": picture(imagecodecs.png_decode),
        "jpeg": picture(imagecodecs.jpeg_decode),
        "webp": picture(imagecodecs.webp_decode),
        "gif": picture(imagecodecs.gif_decode),
        "svg": svg,
        "pdf": pdf,
        "html": page,
        "html-folder": page,
        "markdown": text,
        "text": text,
        "r": text,
        "python": python,
        "yaml": lambda path, _: {"keys": list(yaml.safe_load(path.read_text()))},
        "json": lambda path, _: {"keys": list(json.loads(path.read_text()))},
        "notebook": lambda path, _: {"cells": len(json.loads(path.read_text())["cells"])},
        "sqlite": sqlite,
        "zip": zipped,
        "tar.gz": tarred,
        "rds": r_table,
        "rdata": r_table,
    }


def equal(expected, given) -> bool:
    if isinstance(expected, dict):
        return isinstance(given, dict) and expected.keys() == given.keys() and all(equal(expected[key], given[key]) for key in expected)
    if isinstance(expected, list):
        return len(expected) == len(given) and all(map(equal, expected, given))
    if isinstance(expected, float) or isinstance(given, float):
        return math.isclose(expected, given, abs_tol=1e-3)
    return expected == given


def fault(entry: dict, read, path: Path) -> str | None:
    if entry["state"] == "empty":
        return None if path.stat().st_size == 0 else "the file is not empty"
    noise = io.StringIO()
    try:
        with contextlib.redirect_stdout(noise), contextlib.redirect_stderr(noise):
            given = read(path, entry)
    except Exception as cause:
        error = f"{type(cause).__name__}: {cause}"
        if entry["state"] == "whole":
            return error
        expected = REFUSALS.get(entry["path"])
        return None if expected and expected in error else f"the reader refuses the file for another reason: {error}"
    if entry["state"] != "whole":
        return f"the reader accepts a file that is {entry['state']}"
    if any(name.endswith("InLocus") and not value for name, value in given.items()):
        return "the file has no data in the locus of the study"
    wrong = {name: (value, given.get(name)) for name, value in entry.get("expect", {}).items() if not equal(value, given.get(name))}
    return f"the manifest and the reader differ: {wrong}" if wrong else None


def inventory(root: Path) -> list[tuple[str, str]]:
    found = []
    for path in root.rglob("*"):
        if path.is_symlink():
            raise SystemExit(f"{path} is a link")
        if path.is_file():
            found.append((path.relative_to(root).as_posix(), hashlib.sha256(path.read_bytes()).hexdigest()))
    return sorted(found)


def main() -> None:
    argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter).parse_args()
    project = Path(__file__).parent
    entries = (manifest := json.loads((project / "manifest.json").read_text(encoding="utf-8")))["entries"]
    faults = []
    with tempfile.TemporaryDirectory() as copy:
        # A reader can write a cache beside the file that it reads.
        root = Path(shutil.copytree(project / "files", Path(copy) / "files", symlinks=True))
        if inventory(root) != sorted((member["path"], member["sha256"]) for entry in entries for member in entry["members"]):
            raise SystemExit("the files are not the members of the manifest")
        known = readers(Tracks(root, manifest["study"]))
        types = {entry["type"] for entry in entries if entry["state"] == "whole"}
        if types != known.keys():
            raise SystemExit(f"these types have no whole entry or no reader: {sorted(types ^ known.keys())}")
        for entry in entries:
            if found := fault(entry, known[entry["type"]], root / entry["path"]):
                faults.append(f"{entry['path']}: {found}")
    print("\n".join([*faults, f"sample-project: {len(entries) - len(faults)} of {len(entries)} entries hold"]))
    sys.exit(1 if faults else 0)


if __name__ == "__main__":
    main()
