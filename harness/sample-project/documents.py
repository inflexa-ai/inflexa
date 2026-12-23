"""The tables, spectra, sequences, structures, reports, and documents of the study, and the names that are hard for a file list."""

import gzip
import io
import json
import re
import sqlite3
import tarfile
import uuid
import zipfile
from datetime import date, datetime

import biom
import matplotlib
import nbformat
import numpy as np
import openpyxl
import pandas as pd
import pyarrow as pa
import pyarrow.feather
import pyarrow.parquet
import rdata
from Bio import SeqIO
from Bio.Seq import Seq
from Bio.SeqFeature import FeatureLocation, SeqFeature
from Bio.SeqRecord import SeqRecord
from biotite.structure import Atom, BondList
from biotite.structure import array as atom_array
from biotite.structure.io import pdb, pdbx
from PIL import Image
from pyimzml.ImzMLWriter import ImzMLWriter
from reportlab.pdfgen.canvas import Canvas
from scipy import stats

from project import Project
from study import CONDITION, PROTEIN, SAMPLES, SEED, Study

matplotlib.use("Agg")
NOW = datetime(2026, 1, 1, 12, 0, 0)
STAMP = (2026, 1, 1, 12, 0, 0)
PLATES = 24
WELLS = [f"{row}{column:02d}" for row in "ABCD" for column in range(1, 7)]
THREE = dict(
    zip(
        "ACDEFGHIKLMNPQRSTVWY",
        ["ALA", "CYS", "ASP", "GLU", "PHE", "GLY", "HIS", "ILE", "LYS", "LEU", "MET", "ASN", "PRO", "GLN", "ARG", "SER", "THR", "VAL", "TRP", "TYR"],
        strict=True,
    )
)


def differential(study: Study) -> pd.DataFrame:
    bulk = study.bulk()
    normal = np.log2(bulk / bulk.sum(axis=0) * 1e4 + 1)
    treated = np.array([CONDITION[sample] == "treated" for sample in SAMPLES])
    change = normal[:, treated].mean(axis=1) - normal[:, ~treated].mean(axis=1)
    p = stats.ttest_ind(normal[:, treated], normal[:, ~treated], axis=1).pvalue
    table = pd.DataFrame(
        {
            "gene_id": [gene.id for gene in study.genes],
            "symbol": [gene.symbol for gene in study.genes],
            "log2_fold_change": change.round(4),
            "p_value": np.array([float(f"{value:.3e}") for value in p]),
            "p_adjusted": np.array([float(f"{value:.3e}") for value in stats.false_discovery_control(p)]),
        }
    )
    return table.sort_values(["p_value", "gene_id"], ignore_index=True)


def zip_bytes(files: dict[str, bytes]) -> bytes:
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w", zipfile.ZIP_DEFLATED) as file:
        for name, content in files.items():
            info = zipfile.ZipInfo(name, STAMP)
            info.compress_type, info.external_attr = zipfile.ZIP_DEFLATED, 0o644 << 16
            file.writestr(info, content)
    return buffer.getvalue()


def write_tables(project: Project, study: Study) -> None:
    samples = pd.DataFrame(
        {
            "sample": SAMPLES,
            "condition": [CONDITION[sample] for sample in SAMPLES],
            "collected": [f"2026-01-{i + 5:02d}" for i in range(6)],
            "cells": 100,
            "note": ["", "", 'said "thin"', "", "cut, then frozen", ""],
        }
    )
    project.text("samples.csv", samples.to_csv(index=False, lineterminator="\n"))
    project.add(
        "samples.csv", "csv", "file-grid", "Six samples. Two notes hold a comma or quotes and stay in one cell.", expect={"rows": 6, "columns": list(samples)}
    )

    counts = pd.DataFrame(study.bulk(), index=pd.Index([gene.symbol for gene in study.genes], name="gene"), columns=SAMPLES)
    project.gzip("tables/bulk_counts.tsv.gz", counts.to_csv(sep="\t", lineterminator="\n").encode())
    project.add(
        "tables/bulk_counts.tsv.gz",
        "tsv",
        "file-grid",
        "One row for each gene and one column for each sample.",
        expect={"rows": 120, "columns": ["gene", *SAMPLES], "total": int(study.counts.sum())},
    )

    table = differential(study)
    expect = {"rows": 120, "columns": list(table), "first": table["symbol"][0]}
    see = "The genes with the smallest p value first. The ten genes SMG101 to SMG110 rise."
    arrow = pa.Table.from_pandas(table, preserve_index=False)
    pyarrow.parquet.write_table(arrow, project.path("tables/differential.parquet"))
    project.add("tables/differential.parquet", "parquet", "file-grid", see, expect=expect)
    pyarrow.feather.write_feather(arrow, project.path("tables/results.feather"))
    project.add("tables/results.feather", "feather", "file-grid", see, expect=expect)
    with pa.OSFile(str(project.path("tables/ranked genes.arrow")), "wb") as sink, pa.ipc.new_file(sink, arrow.schema) as writer:
        writer.write_table(arrow)
    project.add("tables/ranked genes.arrow", "arrow", "file-grid", see, expect=expect)

    book = openpyxl.Workbook()
    sheet = book.active
    sheet.title = "samples"
    sheet.append(["sample", "condition", "collected", "cells"])
    for i, sample in enumerate(SAMPLES):
        sheet.append([sample, CONDITION[sample], date(2026, 1, i + 5), 100])
    sheet.append(["sum", None, None, "=SUM(D2:D7)"])
    second = book.create_sheet("genes")
    second.append(["symbol", "id"])
    for gene in study.genes:
        second.append([gene.symbol, gene.id])
    buffer = io.BytesIO()
    book.save(buffer)
    with zipfile.ZipFile(buffer) as file:
        files = {name: file.read(name) for name in file.namelist()}
    files["docProps/core.xml"] = re.sub(rb"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ", b"2026-01-01T12:00:00Z", files["docProps/core.xml"])
    project.bytes("tables/study.xlsx", zip_bytes(files))
    project.add(
        "tables/study.xlsx",
        "xlsx",
        "file-grid",
        "Two sheets, samples and genes. The dates are dates, and the last row holds a formula with no stored value.",
        expect={"sheets": {"samples": 8, "genes": 121}},
    )

    lines = [
        "#version 2.4",
        "## An invented table",
        "\t".join(
            [
                "Hugo_Symbol",
                "Chromosome",
                "Start_Position",
                "End_Position",
                "Reference_Allele",
                "Tumor_Seq_Allele2",
                "Variant_Classification",
                "Variant_Type",
                "Tumor_Sample_Barcode",
            ]
        ),
    ]
    for variant in study.variants:
        gene = next(gene for gene in study.genes if gene.contig == variant.contig and gene.start <= variant.position < gene.end)
        for sample, genotype in zip(SAMPLES, variant.genotypes, strict=True):
            if genotype:
                lines.append(
                    "\t".join(
                        [
                            gene.symbol,
                            variant.contig,
                            str(variant.position + 1),
                            str(variant.position + 1),
                            variant.ref,
                            variant.alt,
                            "Missense_Mutation",
                            "SNP",
                            sample,
                        ]
                    )
                )
    project.text("variants/study.maf", "\n".join(lines) + "\n")
    project.add(
        "variants/study.maf",
        "maf",
        "file-grid",
        "One row for each variant of a sample. The two lines with # are no rows.",
        expect={"rows": len(lines) - 3, "columns": lines[2].split("\t")},
    )

    sets = {"TREATED_UP": study.genes[100:110], "TYPE_MARKERS": study.genes[0:70:5], "SMALL": study.genes[3:6]}
    project.text("tables/gene_sets.gmt", "".join("\t".join([name, "invented", *(gene.symbol for gene in genes)]) + "\n" for name, genes in sets.items()))
    project.add(
        "tables/gene_sets.gmt", "gmt", "file-grid", "Three gene sets of different sizes.", expect={"sets": {name: len(genes) for name, genes in sets.items()}}
    )


def write_plates(project: Project) -> None:
    rng = np.random.default_rng([SEED, 3])
    signals = []
    for plate in range(1, PLATES + 1):
        dose = np.tile([0, 0.1, 0.3, 1, 3, 10], 4)
        signal = (1000 / (1 + dose / (0.5 + plate / 12)) + rng.normal(0, 20, len(WELLS))).round(1)
        signals.append(signal)
        text = pd.DataFrame({"well": WELLS, "dose_um": dose, "signal": signal}).to_csv(index=False, lineterminator="\n")
        name = project.text(f"plates/plate_{plate:03d}.csv", text)
        project.add(
            name, "csv", "file-grid", f"The 24 wells of the plate {plate}.", group="plates", expect={"rows": 24, "columns": ["well", "dose_um", "signal"]}
        )
    project.text("plates/plate_025.csv", f"plates,wells,mean_signal\n{PLATES},{PLATES * len(WELLS)},{np.mean(signals):.1f}\n")
    project.add(
        "plates/plate_025.csv",
        "csv",
        "file-grid",
        "One row: a summary of the plates.",
        group="plates",
        misfit="It is a summary that an analysis wrote. Only its name fits the plates.",
        expect={"rows": 1, "columns": ["plates", "wells", "mean_signal"]},
    )
    project.text("plates/layout of the wells.txt", "Rows A to D are replicates. Columns 1 to 6 are doses.\n")
    project.add("plates/layout of the wells.txt", "text", "code", "One line of text.")


def digest(protein: str) -> list[str]:
    peptides, start = [], 0
    for i, residue in enumerate(protein):
        if residue in "KR" and protein[i + 1 : i + 2] != "P":
            peptides.append(protein[start : i + 1])
            start = i + 1
    return [peptide for peptide in [*peptides, protein[start:]] if 7 <= len(peptide) <= 16]


def write_spectra(project: Project) -> None:
    # pyopenms holds a second copy of Arrow. After its import, pyarrow can no longer open a file.
    import pyopenms as oms

    peptides = [oms.AASequence.fromString(peptide) for peptide in digest(PROTEIN)]
    experiment, identified = oms.MSExperiment(), []

    def add(spectrum, level: int, time: float, mz, intensity, kind) -> None:
        spectrum.setMSLevel(level)
        spectrum.setRT(time)
        spectrum.setNativeID(f"controllerType=0 controllerNumber=1 scan={experiment.size() + 1}")
        spectrum.setType(kind)
        settings = spectrum.getInstrumentSettings()
        settings.setPolarity(oms.IonSource.Polarity.POSITIVE)
        spectrum.setInstrumentSettings(settings)
        spectrum.set_peaks((np.asarray(mz, dtype=np.float64), np.asarray(intensity, dtype=np.float32)))
        experiment.addSpectrum(spectrum)

    # The library adds the masses of the elements in no fixed order, thus the last bits change between two runs.
    masses = [round(peptide.getMZ(2), 5) for peptide in peptides]
    offsets = np.linspace(-0.04, 0.04, 9)
    for scan in range(20):
        time = 10.0 * (scan + 1)
        mz, intensity = [], []
        for i, mass in enumerate(masses):
            height = 1e6 * np.exp(-(((scan - 2 - 2 * i) / 1.5) ** 2))
            for isotope, share in enumerate((1, 0.6, 0.2)):
                mz += list(mass + isotope * 0.50168 + offsets)
                intensity += list(height * share * np.exp(-((offsets / 0.015) ** 2)))
        order = np.argsort(mz, kind="stable")
        add(oms.MSSpectrum(), 1, time, np.array(mz)[order], np.array(intensity)[order], oms.SpectrumSettings.SpectrumType.PROFILE)
        for i, peptide in enumerate(peptides):
            if scan != 2 + 2 * i:
                continue
            ions = sorted(
                round(ion, 5)
                for ion in [peptide.getPrefix(n).getMZ(1, oms.Residue.ResidueType.BIon) for n in range(2, peptide.size())]
                + [peptide.getSuffix(n).getMZ(1, oms.Residue.ResidueType.YIon) for n in range(1, peptide.size())]
            )
            spectrum, precursor = oms.MSSpectrum(), oms.Precursor()
            precursor.setMZ(masses[i])
            precursor.setCharge(2)
            precursor.setIntensity(1e6)
            spectrum.setPrecursors([precursor])
            add(spectrum, 2, time + 1, ions, 1e4 + 500.0 * (np.arange(len(ions)) % 7), oms.SpectrumSettings.SpectrumType.CENTROID)
            identified.append((peptide.toString(), masses[i], time + 1, experiment.size(), ions))
    levels = [spectrum.getMSLevel() for spectrum in experiment]
    expect = {"scans": len(levels), "ms1": levels.count(1), "ms2": levels.count(2), "firstPrecursor": round(identified[0][1], 4)}
    see = f"{levels.count(1)} survey scans, and {levels.count(2)} fragment scans as sticks."
    oms.MzMLFile().store(str(project.path("spectra/run_a.mzML")), experiment)
    project.add("spectra/run_a.mzML", "mzml", "spectra", see, expect=expect)
    oms.MzXMLFile().store(str(project.path("spectra/older run.mzXML")), experiment)
    project.add("spectra/older run.mzXML", "mzxml", "spectra", see, expect=expect)

    blocks = []
    for sequence, mass, time, _, ions in identified:
        peaks = "".join(f"{ion:.4f} {1e4 + 500.0 * (i % 7):.1f}\n" for i, ion in enumerate(ions))
        blocks.append(f"BEGIN IONS\nTITLE={sequence}\nPEPMASS={mass:.4f}\nCHARGE=2+\nRTINSECONDS={time}\n{peaks}END IONS\n")
    project.text("spectra/fragments.mgf", "\n".join(blocks))
    project.add(
        "spectra/fragments.mgf",
        "mgf",
        "spectra",
        f"{len(identified)} fragment scans as sticks.",
        expect={"scans": len(identified), "firstPrecursor": round(identified[0][1], 4)},
    )

    head = [
        "MTD\tmzTab-version\t1.0.0",
        "MTD\tmzTab-mode\tSummary",
        "MTD\tmzTab-type\tIdentification",
        "MTD\tdescription\tAn invented run",
        "MTD\tms_run[1]-location\tfile://run_a.mzML",
        "MTD\tpsm_search_engine_score[1]\t[MS, MS:1001171, Mascot:score, ]",
        "MTD\tfixed_mod[1]\t[MS, MS:1002453, No fixed modifications searched, ]",
        "MTD\tvariable_mod[1]\t[MS, MS:1002454, No variable modifications searched, ]",
        "",
    ]
    head.append(
        "PSH\tsequence\tPSM_ID\taccession\tunique\tdatabase\tdatabase_version\tsearch_engine\tsearch_engine_score[1]\tmodifications\tretention_time\tcharge\texp_mass_to_charge\tcalc_mass_to_charge\tspectra_ref\tpre\tpost\tstart\tend"
    )
    for i, (sequence, mass, time, scan, _) in enumerate(identified):
        start = PROTEIN.index(sequence)
        end = start + len(sequence)
        head.append(
            "\t".join(
                [
                    "PSM",
                    sequence,
                    str(i + 1),
                    "SMG011",
                    "1",
                    "null",
                    "null",
                    "[MS, MS:1001207, Mascot, ]",
                    f"{60 - i}.0",
                    "null",
                    str(time),
                    "2",
                    f"{mass:.4f}",
                    f"{mass:.4f}",
                    f"ms_run[1]:scan={scan}",
                    PROTEIN[start - 1] if start else "-",
                    PROTEIN[end] if end < len(PROTEIN) else "-",
                    str(start + 1),
                    str(end),
                ]
            )
        )
    project.text("spectra/peptides.mzTab", "\n".join(head) + "\n")
    project.add("spectra/peptides.mzTab", "mztab", "file-grid", "One row for each peptide of the protein SMG011.", expect={"psms": len(identified)})

    real, uuid.uuid4 = uuid.uuid4, lambda: uuid.UUID("00000000-0000-4000-8000-000000000002")
    try:
        name = "spectra/tissue.imzML"
        lipids = np.array([184.0733, 734.5694, 760.5851, 782.5670, 810.6007])
        with ImzMLWriter(str(project.path(name)), mode="processed") as writer:
            for y in range(12):
                for x in range(12):
                    inside = (x - 5.5) ** 2 + (y - 5.5) ** 2 < 12
                    writer.addSpectrum(lipids, np.array([900, 300 + 40 * x, 1000 if inside else 50, 200, 100 + 30 * y], dtype=np.float32), (x + 1, y + 1, 1))
    finally:
        uuid.uuid4 = real
    project.add(
        name,
        "imzml",
        "spectra",
        "A picture of 12 by 12 pixels. The mass 760.5851 shows a disc in the center.",
        parts={"spectra/tissue.ibd": "ibd"},
        expect={"pixels": [12, 12], "spectra": 144, "center": 1000.0, "corner": 50.0},
    )
    project.cut("spectra/broken/cut.mzML", "spectra/run_a.mzML")
    project.add("spectra/broken/cut.mzML", "mzml", "spectra", "The viewer says that it cannot read the file.", state="cut")


def write_sequences(project: Project, study: Study) -> None:
    project.text("sequences/proteins.faa", ">SMG011 invented protein\n" + "\n".join(PROTEIN[i : i + 60] for i in range(0, len(PROTEIN), 60)) + "\n")
    project.add("sequences/proteins.faa", "fasta", "sequence", "One protein of 97 residues.", expect={"sequences": {"SMG011": len(PROTEIN)}})
    contig, start, end = study.locus
    record = SeqRecord(Seq(study.reference[contig][start:end]), id="SMP00001.1", name="SMP00001", description="The locus of the invented study")
    record.annotations = {
        "molecule_type": "DNA",
        "topology": "linear",
        "date": "01-JAN-2026",
        "data_file_division": "SYN",
        "organism": "synthetic construct",
        "source": "synthetic construct",
    }
    for gene in study.genes:
        if gene.contig != contig or gene.start < start or gene.end > end:
            continue
        place = FeatureLocation(gene.start - start, gene.end - start, 1 if gene.strand == "+" else -1)
        record.features.append(SeqFeature(place, type="gene", qualifiers={"gene": [gene.symbol]}))
        if gene == study.coding:
            record.features.append(SeqFeature(place, type="CDS", qualifiers={"gene": [gene.symbol], "translation": [PROTEIN]}))
    SeqIO.write(record, project.path("sequences/locus.gb"), "genbank")
    project.add(
        "sequences/locus.gb",
        "genbank",
        "sequence",
        "A sequence of 4,000 bases with its genes. SMG011 has a protein.",
        expect={"length": end - start, "features": len(record.features), "protein": PROTEIN},
    )

    taxa = [f"Taxon_{letter}" for letter in "ABCDEFGH"]
    newick = (
        "(((Taxon_A:0.10,Taxon_B:0.12):0.05,(Taxon_C:0.08,Taxon_D:0.20):0.07):0.10,((Taxon_E:0.15,Taxon_F:0.11):0.04,(Taxon_G:0.30,Taxon_H:0.09):0.06):0.12);"
    )
    project.text("microbiome/taxa.nwk", newick + "\n")
    tree = {"tips": taxa, "length": 1.59}
    project.add("microbiome/taxa.nwk", "newick", "tree", "A tree with eight tips. The branch of Taxon_G is the longest.", expect=tree)
    project.text(
        "microbiome/tree of taxa.nex",
        f"#NEXUS\nBEGIN TAXA;\n  DIMENSIONS NTAX=8;\n  TAXLABELS {' '.join(taxa)};\nEND;\nBEGIN TREES;\n  TREE study = [&R] {newick}\nEND;\n",
    )
    project.add("microbiome/tree of taxa.nex", "nexus", "tree", "The same tree as microbiome/taxa.nwk.", expect=tree)
    counts = np.random.default_rng([SEED, 4]).poisson(np.outer(np.linspace(40, 5, 8), np.ones(6)))
    table = biom.Table(counts.astype(float), taxa, SAMPLES, table_id="invented", create_date=NOW)
    project.text("microbiome/abundance.biom", table.to_json("inflexa sample project", creation_date=NOW) + "\n")
    project.add(
        "microbiome/abundance.biom",
        "biom",
        "file-grid",
        "Eight taxa in six samples. The taxa are the tips of microbiome/taxa.nwk.",
        expect={"taxa": 8, "samples": 6, "total": int(counts.sum())},
    )


def helix(sequence: str) -> list[tuple[str, int, str, np.ndarray]]:
    """The backbone of an ideal alpha helix, one atom after the other from its bond, its angle, and its torsion."""
    psi, omega, phi = np.radians([-47, 180, -57])
    steps = {"N": (1.329, np.radians(116.2), psi), "CA": (1.458, np.radians(121.7), omega), "C": (1.525, np.radians(111.0), phi)}
    points = [np.array([0.0, 0.0, 0.0]), np.array([1.458, 0.0, 0.0]), np.array([1.458 + 1.525 * np.cos(np.radians(69)), 1.525 * np.sin(np.radians(69)), 0.0])]

    def place(bond: float, angle: float, torsion: float, a, b, c) -> np.ndarray:
        forward = (c - b) / np.linalg.norm(c - b)
        normal = np.cross(b - a, forward)
        normal /= np.linalg.norm(normal)
        return c + bond * (-np.cos(angle) * forward + np.sin(angle) * (np.cos(torsion) * np.cross(normal, forward) + np.sin(torsion) * normal))

    for _ in sequence[1:]:
        for name in ("N", "CA", "C"):
            points.append(place(*steps[name], *points[-3:]))
    atoms = []
    for i, residue in enumerate(sequence):
        n, ca, c = points[3 * i : 3 * i + 3]
        oxygen = place(1.231, np.radians(120.1), psi + np.pi, n, ca, c)
        atoms += [("N", i + 1, residue, n), ("CA", i + 1, residue, ca), ("C", i + 1, residue, c), ("O", i + 1, residue, oxygen)]
    return atoms


def write_structures(project: Project) -> None:
    peptide = PROTEIN[:30]
    atoms = [
        Atom(place.round(3), chain_id="A", res_id=number, res_name=THREE[residue], atom_name=name, element=name[0], b_factor=20.0 + number, occupancy=1.0)
        for name, number, residue, place in helix(peptide)
    ]
    model = atom_array(atoms)
    model.bonds = BondList(len(atoms))
    expect = {"atoms": len(atoms), "residues": len(peptide), "chains": ["A"], "sequence": peptide}
    see = "One helix of 30 residues."
    file = pdb.PDBFile()
    file.set_structure(model)
    file.write(project.path("structures/SMG011_helix.pdb"))
    project.add("structures/SMG011_helix.pdb", "pdb", "structure", see, expect=expect)
    for kind, name, make in (("mmcif", "structures/SMG011 model.cif", pdbx.CIFFile), ("bcif", "structures/helix.binary.bcif", pdbx.BinaryCIFFile)):
        file = make()
        pdbx.set_structure(file, model, data_block="SMG011")
        file.write(project.path(name))
        project.add(name, kind, "structure", see, expect=expect)


def figure(project: Project, study: Study) -> None:
    import matplotlib.pyplot as plt

    matplotlib.rcParams.update({"svg.hashsalt": "inflexa", "font.family": "DejaVu Sans"})
    table = differential(study)
    plot, axis = plt.subplots(figsize=(4, 3), dpi=100)
    axis.scatter(
        table["log2_fold_change"],
        -np.log10(table["p_value"]),
        s=8,
        c=["#c0392b" if name in {gene.symbol for gene in study.genes[100:110]} else "#7f8c8d" for name in table["symbol"]],
    )
    axis.set(xlabel="log2 fold change", ylabel="-log10 p", title="Treated against control")
    plot.tight_layout()
    plot.savefig(project.path("figures/volcano.png"), metadata={"Software": None})
    plot.savefig(project.path("figures/treated against control.svg"), metadata={"Date": None, "Creator": None})
    plt.close(plot)
    see = "A volcano plot. Ten red points lie on the right."
    project.add("figures/volcano.png", "png", "figure", see, expect={"width": 400, "height": 300})
    project.add("figures/treated against control.svg", "svg", "figure", see)
    image = Image.open(project.root / "figures/volcano.png").convert("RGB")
    for kind, name in (("jpeg", "figures/small volcano.jpg"), ("webp", "figures/preview.small.webp"), ("gif", "figures/old volcano plot.gif")):
        image.resize((200, 150)).save(project.path(name))
        project.add(name, kind, "figure", see, expect={"width": 200, "height": 150})


def page(title: str, body: str) -> str:
    return f'<!doctype html>\n<html lang="en">\n<head><meta charset="utf-8"><title>{title}</title>\n<style>body {{ font: 14px sans-serif; margin: 2em }} td {{ padding: 0 1em }}</style></head>\n<body><h1>{title}</h1>\n{body}\n</body></html>\n'


def write_reports(project: Project, study: Study) -> None:
    rows = "".join(f"<tr><td>{sample}</td><td>{len(study.reads[sample])}</td></tr>" for sample in SAMPLES)
    script = '<p id="state">The script did not run.</p>\n<script>document.getElementById("state").textContent = "The script ran: " + document.querySelectorAll("tr").length + " samples.";</script>'
    project.text("reports/quality.html", page("Quality of the reads", f"<table>{rows}</table>\n{script}"))
    project.add("reports/quality.html", "html", "frame", "A table of six samples, and the line: The script ran: 6 samples.")
    # An address that no server answers fails in each frame. Only the event of the policy proves that the frame refused it.
    outside = """<p id="state">No answer.</p>
<img src="https://example.invalid/pixel.png" alt="A picture from outside">
<script>
const show = (text) => { document.getElementById("state").textContent = text; };
let refused = false;
document.addEventListener("securitypolicyviolation", ({ disposition, effectiveDirective }) => {
  if (disposition !== "enforce" || effectiveDirective !== "connect-src") return;
  refused = true;
  show("The policy of the frame refused the request.");
});
fetch("https://example.invalid/data.json").catch(() => { if (!refused) show("The request left the frame."); });
</script>"""
    project.text("reports/asks for an outside address.html", page("A page that asks for an outside address", outside))
    project.add(
        "reports/asks for an outside address.html",
        "html",
        "frame",
        "The line: The policy of the frame refused the request. The picture is absent.",
    )
    project.text(
        "reports/summary/index.html",
        '<!doctype html>\n<html lang="en">\n<head><meta charset="utf-8"><title>Summary</title><link rel="stylesheet" href="assets/style.css"></head>\n<body><h1>Summary</h1><p id="state">The script did not run.</p><img src="assets/volcano.png" alt="Volcano plot"><script src="assets/main.js"></script></body></html>\n',
    )
    project.text("reports/summary/assets/style.css", "body { background: #eef6ee; font: 14px sans-serif; }\n")
    project.text("reports/summary/assets/main.js", 'document.getElementById("state").textContent = "The script ran.";\n')
    project.bytes("reports/summary/assets/volcano.png", (project.root / "figures/volcano.png").read_bytes())
    assets = {f"reports/summary/assets/{name}": "asset" for name in ("style.css", "main.js", "volcano.png")}
    project.add(
        "reports/summary",
        "html-folder",
        "frame",
        "A green page with a volcano plot, and the line: The script ran.",
        parts={"reports/summary/index.html": "entry", **assets},
    )


def write_documents(project: Project, study: Study) -> None:
    project.text(
        "README.md",
        "# An invented study\n\nSix samples of an invented tissue, three of them treated. Each file of this project shows a part of the same study.\n\n**No data here comes from a person or an experiment.**\n",
    )
    project.add("README.md", "markdown", "code", "The formatted text, with one title and one bold line.")
    project.text("code/analysis.py", 'import pandas as pd\n\ntable = pd.read_parquet("tables/differential.parquet")\nprint(table.head(10))\n')
    project.add("code/analysis.py", "python", "code", "Four lines of Python with colors.")
    project.text("code/plot of the counts.R", 'counts <- read.delim("tables/bulk_counts.tsv.gz", row.names = 1)\nbarplot(colSums(counts))\n')
    project.add("code/plot of the counts.R", "r", "code", "Two lines of R with colors.")
    project.text("code/parameters.yaml", "samples: 6\ntreated: [S04, S05, S06]\nthreshold: 0.05\n")
    project.add("code/parameters.yaml", "yaml", "code", "Three keys.", expect={"keys": ["samples", "treated", "threshold"]})
    project.text("code/run.info.json", json.dumps({"samples": SAMPLES, "seed": SEED}, indent=2) + "\n")
    project.add("code/run.info.json", "json", "code", "Two keys.", expect={"keys": ["samples", "seed"]})
    book = nbformat.v4.new_notebook(
        cells=[
            nbformat.v4.new_markdown_cell("# The first genes", id="title"),
            nbformat.v4.new_code_cell("print(6 * 100)", id="count", execution_count=1, outputs=[nbformat.v4.new_output("stream", name="stdout", text="600\n")]),
        ],
        metadata={"kernelspec": {"name": "python3", "display_name": "Python 3", "language": "python"}, "language_info": {"name": "python"}},
    )
    project.text("code/first look.ipynb", nbformat.writes(book) + "\n")
    project.add("code/first look.ipynb", "notebook", "drawn", "A title, one cell with code, and its output 600.", expect={"cells": 2})

    canvas = Canvas(str(project.path("documents/protocol.pdf")), pagesize=(300, 400), invariant=1)
    for number, text in enumerate(("Protocol of the invented study", "The second page"), start=1):
        canvas.drawString(30, 350, text)
        canvas.drawString(30, 30, f"Page {number}")
        canvas.showPage()
    canvas.save()
    project.add("documents/protocol.pdf", "pdf", "pdf", "Two pages with one line of text each.", expect={"pages": 2, "text": "Protocol of the invented study"})

    connection = sqlite3.connect(":memory:")
    connection.execute("CREATE TABLE genes (id TEXT PRIMARY KEY, symbol TEXT NOT NULL, contig TEXT NOT NULL, start INTEGER NOT NULL)")
    connection.executemany("INSERT INTO genes VALUES (?, ?, ?, ?)", [(gene.id, gene.symbol, gene.contig, gene.start) for gene in study.genes])
    connection.commit()
    project.bytes("archives/genes.sqlite", connection.serialize())
    project.add("archives/genes.sqlite", "sqlite", "summary", "One table, genes, with 120 rows.", expect={"tables": {"genes": 120}})
    held = {name: (project.root / name).read_bytes() for name in ("samples.csv", "README.md")}
    project.bytes("archives/delivery.zip", zip_bytes(held))
    project.add("archives/delivery.zip", "zip", "summary", "Two files, samples.csv and README.md.", expect={"files": sorted(held)})
    buffer = io.BytesIO()
    with tarfile.open(fileobj=buffer, mode="w", format=tarfile.PAX_FORMAT) as file:
        for name, content in held.items():
            info = tarfile.TarInfo(name)
            info.size, info.mtime = len(content), 1_767_268_800
            file.addfile(info, io.BytesIO(content))
    project.gzip("archives/raw delivery.tar.gz", buffer.getvalue())
    project.add("archives/raw delivery.tar.gz", "tar.gz", "summary", "Two files, samples.csv and README.md.", expect={"files": sorted(held)})

    # rdata does not know the string columns of pandas 3.
    table = differential(study).astype({"gene_id": object, "symbol": object})
    see = "The facts of the file and the download. No viewer reads the format."
    for name, write, content in (("tables/for R.rds", rdata.write_rds, table), ("tables/workspace.of.R.RData", rdata.write_rda, {"differential": table})):
        write(project.path(name), content)
        project.gzip(name, gzip.decompress((project.root / name).read_bytes()))
    project.add("tables/for R.rds", "rds", "summary", see, expect={"rows": 120, "columns": list(table)})
    project.add("tables/workspace.of.R.RData", "rdata", "summary", see, expect={"rows": 120, "columns": list(table)})


def write_hard_names(project: Project) -> None:
    project.bytes("hard cases/empty.csv", b"")
    project.add("hard cases/empty.csv", "csv", "file-grid", "The viewer says that the file is empty.", state="empty")
    project.bytes("hard cases/really_a_picture.csv", (project.root / "figures/volcano.png").read_bytes())
    project.add(
        "hard cases/really_a_picture.csv",
        "csv",
        "file-grid",
        "The viewer says that the content is no table. The file is a picture with a wrong extension.",
        state="refused",
    )
    name = "hard cases/Übersicht der Größen – naïve Zellen, 結果 (Kopie 2).csv"
    project.text(name, "größe,wert\nµm,1\n")
    project.add(name, "csv", "file-grid", "The name shows each letter, and the table has the column größe.", expect={"rows": 1, "columns": ["größe", "wert"]})
    name = "hard cases/" + "a_name_that_does_not_end_" * 5 + "and_then_it_ends_here.txt"
    project.text(name, "The name of this file is long.\n")
    project.add(name, "text", "code", "A list cuts the name and keeps its extension. The full name is in reach.")
