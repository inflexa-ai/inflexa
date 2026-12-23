"""One invented study: six samples of a tissue, three of them treated. Each file of the project shows a part of it."""

from dataclasses import dataclass, field

import numpy as np

SEED = 20261223
SAMPLES = [f"S{i:02d}" for i in range(1, 7)]
CONDITION = {sample: "control" if i < 3 else "treated" for i, sample in enumerate(SAMPLES)}
CELL_TYPES = ["B cell", "Endothelial", "Epithelial", "Fibroblast", "Monocyte", "NK cell", "T cell"]
IMMUNE = {"B cell", "Monocyte", "NK cell", "T cell"}
CELLS_PER_SAMPLE = 100
CONTIGS = {"chrS1": 40_000, "chrS2": 20_000}
READ_LENGTH = 75
FRAGMENT = 200
SLIDE = 1024
MICRONS_PER_PIXEL = 0.5

# An invented protein with sites for trypsin. The gene SMG011 codes for it.
PROTEIN = "MAEELVKDTGSLAQRWEELFNKAGVPLTEDYARHNVSELLKQGTFDPAEVIRYLNSEWGKTAIDLMQERSPLVGHEAKWTNYEDLIRQFGASEVLHK"
CODONS = dict(
    zip(
        "ACDEFGHIKLMNPQRSTVWY",
        ["GCT", "TGT", "GAT", "GAA", "TTT", "GGT", "CAT", "ATT", "AAA", "CTG", "ATG", "AAT", "CCT", "CAG", "CGT", "TCT", "ACC", "GTT", "TGG", "TAT"],
        strict=True,
    )
)
COMPLEMENT = str.maketrans("ACGT", "TGCA")


def reverse_complement(sequence: str) -> str:
    return sequence.translate(COMPLEMENT)[::-1]


@dataclass(frozen=True)
class Gene:
    symbol: str
    id: str
    contig: str
    start: int
    end: int
    strand: str


@dataclass(frozen=True)
class Variant:
    contig: str
    position: int
    ref: str
    alt: str
    genotypes: tuple[int, ...]


@dataclass(frozen=True)
class Read:
    name: str
    contig: str
    start: int
    mate: int
    sequence: str
    reverse: bool


@dataclass
class Study:
    genes: list[Gene]
    reference: dict[str, str]
    variants: list[Variant]
    counts: np.ndarray
    sample: np.ndarray
    cell_type: np.ndarray
    known_type: np.ndarray
    barcodes: list[str]
    leiden: np.ndarray
    quality: np.ndarray
    pca: np.ndarray
    umap: np.ndarray
    position: np.ndarray
    protein: np.ndarray
    reads: dict[str, list[Read]] = field(default_factory=dict)

    @property
    def coding(self) -> Gene:
        return self.genes[10]

    @property
    def locus(self) -> tuple[str, int, int]:
        """Zero-based and half-open. Each track has data in it."""
        return ("chrS1", 4_000, 8_000)

    @property
    def cell_names(self) -> list[str]:
        return [f"{sample}_{barcode}" for sample, barcode in zip(self.sample, self.barcodes, strict=True)]

    def bulk(self) -> np.ndarray:
        """The counts of each gene in each sample, as the sum of its cells."""
        return np.stack([self.counts[self.sample == sample].sum(axis=0) for sample in SAMPLES], axis=1)


def make_genes() -> list[Gene]:
    genes = []
    for i in range(120):
        contig, slot = ("chrS1", i) if i < 80 else ("chrS2", i - 80)
        start = 100 + 500 * slot
        genes.append(Gene(f"SMG{i + 1:03d}", f"SYNG{i + 1:011d}", contig, start, start + 3 * (len(PROTEIN) + 1), "+" if i % 2 == 0 else "-"))
    return genes


def make_reads(rng: np.random.Generator, sample: int, genes: list[Gene], weights: np.ndarray, reference: dict[str, str], variants: list[Variant]) -> list[Read]:
    haplotypes = []
    for copy in (1, 2):
        contigs = {name: list(sequence) for name, sequence in reference.items()}
        for variant in variants:
            if variant.genotypes[sample] >= copy:
                contigs[variant.contig][variant.position] = variant.alt
        haplotypes.append({name: "".join(bases) for name, bases in contigs.items()})
    reads = []
    for i, gene_index in enumerate(rng.choice(len(genes), size=400, p=weights / weights.sum())):
        gene = genes[gene_index]
        start = int(rng.integers(gene.start - 50, gene.end - FRAGMENT + 50))
        mate = start + FRAGMENT - READ_LENGTH
        bases = haplotypes[int(rng.integers(2))][gene.contig]
        name = f"{SAMPLES[sample]}:{i + 1:04d}"
        reads.append(Read(name, gene.contig, start, mate, bases[start : start + READ_LENGTH], False))
        reads.append(Read(name, gene.contig, mate, start, bases[mate : mate + READ_LENGTH], True))
    return reads


def make_study() -> Study:
    rng = np.random.default_rng(SEED)
    genes = make_genes()

    reference = {name: "".join(rng.choice(list("ACGT"), size=length)) for name, length in CONTIGS.items()}
    coding = genes[10]
    bases = "".join(CODONS[residue] for residue in PROTEIN) + "TAA"
    contig = reference[coding.contig]
    reference[coding.contig] = contig[: coding.start] + bases + contig[coding.end :]

    variants = []
    for i in range(16):
        gene = genes[8 + i if i < 8 else 5 * i]
        position = gene.start + 40 + 10 * i
        ref = reference[gene.contig][position]
        alt = "ACGT"[("ACGT".index(ref) + 1 + i % 3) % 4]
        genotypes = [int(value) for value in rng.integers(0, 3, size=len(SAMPLES))]
        genotypes[i % len(SAMPLES)] = 1
        variants.append(Variant(gene.contig, position, ref, alt, tuple(genotypes)))
    variants.sort(key=lambda variant: (variant.contig, variant.position))

    cells = CELLS_PER_SAMPLE * len(SAMPLES)
    sample = np.repeat(SAMPLES, CELLS_PER_SAMPLE)
    kind = rng.choice(len(CELL_TYPES), size=cells, p=[0.1, 0.1, 0.25, 0.15, 0.1, 0.1, 0.2])
    mean = np.tile(rng.gamma(1.2, 0.5, size=len(genes)), (cells, 1))
    for t in range(len(CELL_TYPES)):
        mean[np.ix_(kind == t, range(10 * t, 10 * t + 10))] += 6
    treated = np.array([CONDITION[name] == "treated" for name in sample])
    mean[np.ix_(treated, range(100, 110))] *= 5
    counts = rng.poisson(mean).astype(np.int32)

    normal = np.log1p(counts / counts.sum(axis=1, keepdims=True) * 1e3)
    u, s, vt = np.linalg.svd(normal - normal.mean(axis=0), full_matrices=False)
    sign = np.sign(vt[np.arange(10), np.abs(vt[:10]).argmax(axis=1)])
    pca = np.round(u[:, :10] * s[:10] * sign, 3).astype(np.float32)
    angle = 2 * np.pi * kind / len(CELL_TYPES)
    umap = np.round(np.stack([8 * np.cos(angle), 8 * np.sin(angle)], axis=1) + rng.normal(0, 0.8, (cells, 2)), 3).astype(np.float32)
    # The epithelial cells lie in a band, and the other cells lie around it.
    x = rng.uniform(30, SLIDE - 30, cells)
    y = np.where(kind == CELL_TYPES.index("Epithelial"), SLIDE / 2 + 120 * np.sin(x / 150) + rng.normal(0, 35, cells), rng.uniform(30, SLIDE - 30, cells))
    known = rng.random(cells) >= 0.05
    quality = np.round(rng.beta(8, 2, cells), 3)
    quality[rng.choice(cells, 12, replace=False)] = np.nan
    protein = rng.poisson(np.where(np.arange(5) == (kind % 5)[:, None], 40, 3)).astype(np.int32)

    study = Study(
        genes=genes,
        reference=reference,
        variants=variants,
        counts=counts,
        sample=sample,
        cell_type=np.array(CELL_TYPES)[kind],
        known_type=known,
        barcodes=["".join(rng.choice(list("ACGT"), 16)) + "-1" for _ in range(cells)],
        leiden=np.where(rng.random(cells) < 0.97, kind, (kind + 1) % len(CELL_TYPES)),
        quality=quality,
        pca=pca,
        umap=umap,
        position=np.round(np.stack([x, y], axis=1), 1),
        protein=protein,
    )
    bulk = study.bulk()
    for i, name in enumerate(SAMPLES):
        study.reads[name] = make_reads(rng, i, genes, bulk[:, i].astype(float), reference, variants)
    return study
