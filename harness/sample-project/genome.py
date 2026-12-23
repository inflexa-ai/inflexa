"""The reference, the reads, and each track over the reference."""

import hashlib
import os
import tempfile
from datetime import datetime
from pathlib import Path

import cooler
import h5py
import numpy as np
import pandas as pd
import pybigtools
import pysam
import pysam.bcftools

from project import Project
from study import CONTIGS, READ_LENGTH, SAMPLES, SEED, Study, reverse_complement

REFERENCE = "genome/synthetic.fa"
RESOLUTIONS = [1_000, 2_000, 5_000]


def quality(name: str) -> str:
    """Falls to the end of the read, as in a real run."""
    return "".join(chr(33 + max(12, 38 - (i // 6) - (ord(name[-1]) + i) % 4)) for i in range(READ_LENGTH))


def coverage(study: Study, sample: str) -> dict[str, np.ndarray]:
    depth = {name: np.zeros(length, dtype=int) for name, length in CONTIGS.items()}
    for read in study.reads[sample]:
        depth[read.contig][read.start : read.start + READ_LENGTH] += 1
    return depth


def runs(depth: np.ndarray):
    edges = np.flatnonzero(np.diff(depth)) + 1
    for start, end in zip([0, *edges], [*edges, len(depth)], strict=True):
        if depth[start]:
            yield int(start), int(end), int(depth[start])


def write_reference(project: Project, study: Study) -> None:
    lines = []
    for name, sequence in study.reference.items():
        lines += [f">{name} invented", *(sequence[i : i + 60] for i in range(0, len(sequence), 60))]
    project.text(REFERENCE, "\n".join(lines) + "\n")
    pysam.faidx(str(project.root / REFERENCE))
    project.add(REFERENCE, "fasta", "sequence", "Two invented contigs, chrS1 and chrS2.", parts={f"{REFERENCE}.fai": "index"}, expect={"sequences": CONTIGS})


def write_reads(project: Project, study: Study) -> None:
    for sample in SAMPLES:
        for mate, reverse in ((1, False), (2, True)):
            reads = [read for read in study.reads[sample] if read.reverse is reverse]
            text = "".join(
                f"@{read.name}/{mate}\n{reverse_complement(read.sequence) if reverse else read.sequence}\n+\n{quality(read.name)}\n" for read in reads
            )
            name = project.gzip(f"reads/{sample}_R{mate}.fastq.gz", text.encode())
            project.add(
                name,
                "fastq",
                "sequence",
                f"The reads {mate} of the sample {sample}, with a quality that falls to the end.",
                group="reads",
                expect={"reads": len(reads), "length": READ_LENGTH},
            )
    project.text("reads/README.md", "# Reads\n\nInvented reads of six samples. `R1` and `R2` are the two ends of one fragment.\n")
    project.add("reads/README.md", "markdown", "code", "The formatted text, with one title.")


def segments(study: Study, sample: str, header: pysam.AlignmentHeader):
    names = list(CONTIGS)
    for read in sorted(study.reads[sample], key=lambda read: (names.index(read.contig), read.start, read.name)):
        segment = pysam.AlignedSegment(header)
        segment.query_name = read.name
        segment.flag = 0x1 | 0x2 | (0x10 | 0x80 if read.reverse else 0x20 | 0x40)
        segment.reference_id = names.index(read.contig)
        segment.reference_start = read.start
        segment.mapping_quality = 60
        segment.cigarstring = f"{READ_LENGTH}M"
        segment.next_reference_id = segment.reference_id
        segment.next_reference_start = read.mate
        segment.template_length = (-1 if read.reverse else 1) * (abs(read.mate - read.start) + READ_LENGTH)
        segment.query_sequence = read.sequence
        text = quality(read.name)
        segment.query_qualities = pysam.qualitystring_to_array(text[::-1] if read.reverse else text)
        segment.set_tag("RG", sample)
        yield segment


def in_locus(study: Study, sample: str) -> int:
    contig, start, end = study.locus
    return sum(read.contig == contig and read.start < end and read.start + READ_LENGTH > start for read in study.reads[sample])


def write_alignments(project: Project, study: Study) -> None:
    def header(sample: str) -> pysam.AlignmentHeader:
        return pysam.AlignmentHeader.from_dict(
            {
                "HD": {"VN": "1.6", "SO": "coordinate"},
                "SQ": [{"SN": name, "LN": len(sequence), "M5": hashlib.md5(sequence.encode()).hexdigest()} for name, sequence in study.reference.items()],
                "RG": [{"ID": sample, "SM": sample}],
            }
        )

    for sample in SAMPLES:
        name = f"alignments/{sample}.bam"
        head = header(sample)
        with pysam.AlignmentFile(project.path(name), "wb", header=head) as file:
            for segment in segments(study, sample, head):
                file.write(segment)
        expect = {"reads": len(study.reads[sample]), "readsInLocus": in_locus(study, sample)}
        if sample == "S05":
            project.add(
                name,
                "bam",
                "genome-tracks",
                "The viewer says that the index file is missing.",
                group="alignments",
                missing=[".bai"],
                reference=REFERENCE,
                expect={"reads": expect["reads"]},
            )
            continue
        pysam.index(str(project.root / name))
        project.add(
            name,
            "bam",
            "genome-tracks",
            f"The reads of the sample {sample} below the genes, in pairs.",
            parts={f"{name}.bai": "index"},
            group="alignments",
            reference=REFERENCE,
            expect=expect,
        )

    name = "alignments/cram/S01.cram"
    head = header("S01")
    # A writer that gets the reference as a file puts its full path on this machine into the header. Here it finds each
    # contig by its checksum.
    with tempfile.TemporaryDirectory() as contigs:
        for sequence in study.reference.values():
            (Path(contigs) / hashlib.md5(sequence.encode()).hexdigest()).write_text(sequence)
        os.environ["REF_PATH"] = f"{contigs}/%s"
        with pysam.AlignmentFile(project.path(name), "wc", header=head) as file:
            for segment in segments(study, "S01", head):
                file.write(segment)
    pysam.index(str(project.root / name))
    project.add(
        name,
        "cram",
        "genome-tracks",
        "The same reads as alignments/S01.bam.",
        parts={f"{name}.crai": "index"},
        reference=REFERENCE,
        expect={"reads": len(study.reads["S01"]), "readsInLocus": in_locus(study, "S01")},
    )
    project.cut("alignments/broken/cut.bam", "alignments/S01.bam")
    project.add("alignments/broken/cut.bam", "bam", "genome-tracks", "The viewer says that it cannot read the file.", state="cut")


def write_variants(project: Project, study: Study) -> None:
    lines = ["##fileformat=VCFv4.3", '##FILTER=<ID=PASS,Description="All filters passed">']
    lines += [f"##contig=<ID={name},length={length}>" for name, length in CONTIGS.items()]
    lines += [
        '##INFO=<ID=AC,Number=A,Type=Integer,Description="Count of the alternative allele">',
        '##FORMAT=<ID=GT,Number=1,Type=String,Description="Genotype">',
    ]
    lines.append("\t".join(["#CHROM", "POS", "ID", "REF", "ALT", "QUAL", "FILTER", "INFO", "FORMAT", *SAMPLES]))
    for i, variant in enumerate(study.variants):
        calls = [["0/0", "0/1", "1/1"][genotype] for genotype in variant.genotypes]
        lines.append(
            "\t".join(
                [
                    variant.contig,
                    str(variant.position + 1),
                    f"var{i + 1:02d}",
                    variant.ref,
                    variant.alt,
                    "60",
                    "PASS",
                    f"AC={sum(variant.genotypes)}",
                    "GT",
                    *calls,
                ]
            )
        )
    plain = project.path("variants/study.vcf")
    project.text("variants/study.vcf", "\n".join(lines) + "\n")
    name = "variants/study.vcf.gz"
    pysam.tabix_compress(str(plain), str(project.root / name))
    pysam.tabix_index(str(project.root / name), preset="vcf")
    contig, start, end = study.locus
    expect = {
        "variants": len(study.variants),
        "samples": len(SAMPLES),
        "variantsInLocus": sum(v.contig == contig and start <= v.position < end for v in study.variants),
    }
    see = "The variants as marks over the genes, and the genotypes of the six samples."
    project.add(name, "vcf", "genome-tracks", see, parts={f"{name}.tbi": "index"}, reference=REFERENCE, expect=expect)
    bcf = "variants/calls.bcf"
    pysam.bcftools.view("--no-version", "-Ob", "-o", str(project.root / bcf), str(plain), catch_stdout=False)
    pysam.bcftools.index(str(project.root / bcf))
    plain.unlink()
    project.add(bcf, "bcf", "genome-tracks", see, parts={f"{bcf}.csi": "index"}, reference=REFERENCE, expect=expect)


def write_intervals(project: Project, study: Study) -> None:
    ordered = sorted(study.genes, key=lambda gene: (gene.contig, gene.start))
    contig, start, end = study.locus
    expect = {"records": len(ordered), "recordsInLocus": sum(gene.contig == contig and gene.start < end and gene.end > start for gene in ordered)}

    rows = [(gene.contig, gene.start, gene.end, f"{gene.symbol}\t{100 + 5 * i}\t{gene.strand}") for i, gene in enumerate(ordered)]
    project.text("intervals/genes.bed", "".join(f"{chrom}\t{first}\t{last}\t{rest}\n" for chrom, first, last, rest in rows))
    project.add(
        "intervals/genes.bed",
        "bed",
        "genome-tracks",
        "One box for each gene, with its symbol and its direction.",
        group="genes",
        reference=REFERENCE,
        expect=expect,
    )
    pybigtools.open(str(project.path("intervals/genes.bb")), "w").write(CONTIGS, iter(rows))
    project.add("intervals/genes.bb", "bigbed", "genome-tracks", "The same boxes as intervals/genes.bed.", group="genes", reference=REFERENCE, expect=expect)

    gtf, gff = [], ["##gff-version 3", *(f"##sequence-region {name} 1 {length}" for name, length in CONTIGS.items())]
    for gene in ordered:
        place = [gene.contig, "invented"]
        span = [str(gene.start + 1), str(gene.end), ".", gene.strand]
        names = f'gene_id "{gene.id}"; gene_name "{gene.symbol}";'
        gtf.append("\t".join([*place, "gene", *span, ".", names]))
        for feature in ("transcript", "exon"):
            gtf.append("\t".join([*place, feature, *span, ".", f'{names} transcript_id "{gene.id}.1";']))
        gff.append("\t".join([*place, "gene", *span, ".", f"ID={gene.id};Name={gene.symbol}"]))
        gff.append("\t".join([*place, "mRNA", *span, ".", f"ID={gene.id}.1;Parent={gene.id}"]))
    features = {"genes": expect["records"], "genesInLocus": expect["recordsInLocus"]}
    project.text("intervals/genes.gtf", "\n".join(gtf) + "\n")
    project.add("intervals/genes.gtf", "gtf", "genome-tracks", "The 120 genes, each with one transcript.", group="genes", reference=REFERENCE, expect=features)
    project.text("intervals/genes.gff3", "\n".join(gff) + "\n")
    project.add(
        "intervals/genes.gff3", "gff3", "genome-tracks", "The 120 genes, each with one transcript.", group="genes", reference=REFERENCE, expect=features
    )

    peaks = []
    for name, depth in coverage(study, "S01").items():
        for first, last, _ in runs((depth >= 4).astype(int)):
            top = int(depth[first:last].max())
            peaks.append((name, first, last, f"peak{len(peaks) + 1}", min(1000, 100 * top), ".", top, -1, -1, int(depth[first:last].argmax())))
    project.text("intervals/S01_peaks.narrowPeak", "".join("\t".join(map(str, peak)) + "\n" for peak in peaks))
    inside = sum(peak[0] == contig and peak[1] < end and peak[2] > start for peak in peaks)
    project.add(
        "intervals/S01_peaks.narrowPeak",
        "narrowpeak",
        "genome-tracks",
        "Boxes where the signal of signal/S01.bw is high.",
        reference=REFERENCE,
        expect={"records": len(peaks), "recordsInLocus": inside},
    )


def write_signal(project: Project, study: Study) -> None:
    contig, start, end = study.locus
    for sample in SAMPLES:
        depth = coverage(study, sample)
        name = f"signal/{sample}.bw"
        values = ((chrom, first, last, float(value)) for chrom in CONTIGS for first, last, value in runs(depth[chrom]))
        pybigtools.open(str(project.path(name)), "w").write(CONTIGS, values)
        project.add(
            name,
            "bigwig",
            "genome-tracks",
            f"The depth of the reads of alignments/{sample}.bam.",
            group="signal",
            reference=REFERENCE,
            expect={"contigs": CONTIGS, "maxInLocus": float(depth[contig][start:end].max())},
        )


def write_contacts(project: Project) -> None:
    rng = np.random.default_rng([SEED, 1])
    bins = cooler.binnify(pd.Series(CONTIGS), RESOLUTIONS[0])
    first, second = np.triu_indices(len(bins))
    same = bins["chrom"].astype(str).to_numpy()[first] == bins["chrom"].astype(str).to_numpy()[second]
    # Two blocks on chrS1, as two domains.
    block = np.where(bins["chrom"] == "chrS1", (bins["start"] >= 18_000).astype(int), 2)
    mean = np.where(same, 60 / (1 + second - first), 0.4) * np.where(block[first] == block[second], 1.6, 0.7)
    counts = rng.poisson(mean)
    pixels = pd.DataFrame({"bin1_id": first, "bin2_id": second, "count": counts})[counts > 0]
    base, dated, name = project.path("contacts/base.cool"), project.path("contacts/dated.mcool"), "contacts/S01.mcool"
    cooler.create_cooler(str(base), bins, pixels, ordered=True)
    cooler.zoomify_cooler(str(base), str(dated), RESOLUTIONS, chunksize=100_000)
    # HDF5 keeps the bytes of a changed attribute, thus the groups go into a new file.
    with h5py.File(dated) as source, h5py.File(project.root / name, "w") as file:
        file.attrs.update(source.attrs)
        for resolution, level in source["resolutions"].items():
            group = file.create_group(f"resolutions/{resolution}")
            group.attrs.update({**level.attrs, "creation-date": datetime(2026, 1, 1).isoformat()})
            for part in level:
                level.copy(part, group)
    base.unlink()
    dated.unlink()
    project.add(name, "mcool", "contact-map", "A bright diagonal with two blocks on chrS1.", expect={"resolutions": RESOLUTIONS, "contacts": int(counts.sum())})


def write_genome(project: Project, study: Study) -> None:
    write_reference(project, study)
    write_reads(project, study)
    write_alignments(project, study)
    write_variants(project, study)
    write_intervals(project, study)
    write_signal(project, study)
    write_contacts(project)
