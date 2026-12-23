#!/usr/bin/env -S uv run --script
# /// script
# requires-python = "==3.12.*"
# dependencies = [
#     "anndata", "biom-format", "biopython", "biotite", "cooler", "h5py", "imagecodecs", "matplotlib", "mudata",
#     "nbformat", "nibabel", "numpy", "ome-zarr", "openpyxl", "pandas", "pillow", "pyarrow", "pybigtools", "pydicom",
#     "pyimzml", "pylibCZIrw", "pynrrd", "pyopenms", "pysam", "rdata", "reportlab", "scipy", "spatialdata", "tifffile",
#     "zarr",
# ]
# ///
"""Make the files and the manifest of the sample project.

    bun run sample:generate

The run replaces `files/` and `manifest.json` beside this script. Each run on one platform
gives the same bytes. The compression libraries of another platform give other bytes for the same content.
"""

import argparse
import contextlib
import shutil
import tempfile
from pathlib import Path

from cells import write_cells
from documents import figure, write_documents, write_hard_names, write_plates, write_reports, write_sequences, write_spectra, write_structures, write_tables
from genome import write_genome
from images import write_images
from project import Project
from study import CONDITION, CONTIGS, make_study

ABSENT = [
    {
        "type": "h5seurat",
        "viewer": "summary",
        "reason": "Only the R package SeuratDisk writes it, and the generator of this project uses Python only.",
    },
    {"type": "ndpi", "viewer": "summary", "reason": "Only the software of the scanner writes it."},
    {"type": "mrxs", "viewer": "summary", "reason": "Only the software of the scanner writes it."},
    {"type": "isyntax", "viewer": "summary", "reason": "Only the software of the scanner writes it."},
    {"type": "nd2", "viewer": "summary", "reason": "Only the software of the microscope writes it."},
    {"type": "lif", "viewer": "summary", "reason": "Only the software of the microscope writes it."},
    {"type": "thermo-raw", "viewer": "summary", "reason": "Only the software of the instrument writes it."},
    {"type": "vendor-ms", "viewer": "summary", "reason": "Only the software of the instrument writes it."},
    {
        "type": "tool-reports",
        "viewer": "frame",
        "reason": "The pages of MultiQC, FastQC, Krona, Quarto, and Cell Ranger are too large for git, or need a license. The folder reports/ holds pages of the same shapes.",
    },
]


def main() -> None:
    argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter).parse_args()
    target = Path(__file__).resolve().parent
    study = make_study()
    with tempfile.TemporaryDirectory() as folder, contextlib.chdir(folder):
        # Some formats hold the path that their writer got, thus the path must be relative.
        project = Project(Path("files"))
        write_cells(project, study)
        write_genome(project, study)
        write_images(project, study)
        write_tables(project, study)
        write_plates(project)
        write_sequences(project, study)
        write_structures(project)
        figure(project, study)
        write_reports(project, study)
        write_documents(project, study)
        write_hard_names(project)
        write_spectra(project)
        contig, start, end = study.locus
        facts = {"title": "An invented study of six samples", "samples": CONDITION, "contigs": CONTIGS, "locus": f"{contig}:{start + 1}-{end}"}
        manifest = project.manifest(facts, ABSENT)
        shutil.rmtree(target / "files", ignore_errors=True)
        shutil.copytree(project.root, target / "files")
        (target / "manifest.json").write_text(manifest, encoding="utf-8")
    print(f"sample-project: {len(project.entries)} entries in {target}")


if __name__ == "__main__":
    main()
