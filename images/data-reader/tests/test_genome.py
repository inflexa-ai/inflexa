"""Alignments and variants. `samtools` and `bcftools`, through pysam, give the numbers to compare with.

`genome/exome.bam` is a part of the exome of HG00096 of the 1000 Genomes Project at TP53 (GRCh37), and `genome/calls.vcf.gz` a part of the
variants of HG001 of Genome in a Bottle (GRCh38). Both are public.
"""

import gzip
import random
import shutil
import struct
from collections.abc import Iterator
from pathlib import Path
from typing import Any

import numpy as np
import pysam
import pytest

from tests.client import Answer, Reader
from tests.host import Host

REAL = Path(__file__).parent / "genome"
UNSUPPORTED = (422, "unsupported")
NOT_FOUND = (404, "not_found")
EXON_2 = ("17", 7_579_839, 7_579_940)
Spot = tuple[str, int, int]


class Genome:
    def __init__(self, reader: Reader, host: Host, folder: Path) -> None:
        self.reader, self.host, self.folder = reader, host, folder

    def add(self, source: Path, name: str) -> str:
        shutil.copyfile(source, self.folder / name)
        return name

    def ask(self, kind: str, *names: str, places: list[Spot] | None = None, limit: int = 500, **asked: Any) -> Answer:
        spots = [{"sequence": one, "from": first, "to": last} for one, first, last in places or []]
        more = {"places": spots, **asked} if places else asked
        return self.reader.read(self.host.grant(*names), kind, limit=limit, **more)

    def coverage(self, *names: str, places: list[Spot], quality: int = 0, depth: int = 20) -> list[dict[str, Any]]:
        answer = self.ask("coverage", *names, places=places, quality=quality, depth=depth)
        assert answer.status == 200, answer.json
        found: list[dict[str, Any]] = answer.json["places"]
        return found

    def variants(self, *names: str, places: list[Spot], samples: tuple[str, ...] = (), limit: int = 500) -> dict[str, Any]:
        answer = self.ask("variants", *names, places=places, samples=list(samples), limit=limit)
        assert answer.status == 200, answer.json
        return answer.json


@pytest.fixture
def genome(reader: Reader, host: Host, files: Path) -> Iterator[Genome]:
    before = set(files.iterdir())
    yield Genome(reader, host, files)
    for path in set(files.iterdir()) - before:
        path.unlink()


def depths(path: Path, place: Spot, quality: int = 0) -> np.ndarray[Any, Any]:
    name, first, last = place
    lines = pysam.depth("-a", "-Q", str(quality), "-r", f"{name}:{first}-{last}", str(path)).splitlines()
    return np.array([int(line.split("\t")[2]) for line in lines])


def check(told: dict[str, Any], path: Path, place: Spot, quality: int = 0, depth: int = 20) -> None:
    expected = depths(path, place, quality)
    assert told["bases"] == len(expected) == place[2] - place[1] + 1
    found = [told[name] for name in ("mean", "min", "median", "max", "covered", "enough")]
    numbers = (expected.mean(), expected.min(), np.median(expected), expected.max(), (expected > 0).sum(), (expected >= depth).sum())
    np.testing.assert_allclose(found, numbers)
    low = np.flatnonzero(expected < depth) + place[1]
    gaps = [[int(one[0]), int(one[-1])] for one in np.split(low, np.flatnonzero(np.diff(low) > 1) + 1) if len(one)]
    assert (told["gapCount"], told["gaps"]) == (len(gaps), gaps[:20])
    with pysam.AlignmentFile(str(path)) as file:
        reads = [one for one in file.fetch(place[0], place[1] - 1, place[2]) if one.mapping_quality >= quality and not one.flag & 0x704]
    assert told["reads"] == len(reads)


@pytest.mark.parametrize("is_indexed", [True, False])
def test_the_depth_of_a_real_exome(genome: Genome, is_indexed: bool) -> None:
    names = [genome.add(REAL / "exome.bam", "exome.bam"), *([genome.add(REAL / "exome.bam.bai", "exome.bam.bai")] if is_indexed else [])]
    chance = random.Random(3)
    places = [EXON_2, ("17", 7_578_000, 7_580_400), ("17", 1, 500), ("1", 1, 9)]
    places += [("17", first := chance.randrange(7_578_000, 7_580_300), first + chance.randrange(300)) for _ in range(30)]
    for quality in (0, 60):
        for place, told in zip(places, genome.coverage(*names, places=places, quality=quality), strict=True):
            check(told, REAL / "exome.bam", place, quality)


def test_the_facts(genome: Genome) -> None:
    name = genome.add(REAL / "exome.bam", "exome.bam")
    before = genome.reader.next_line()
    facts = genome.ask("facts", name).json
    assert (facts["viewer"], facts["samples"], facts["indexed"]) == ("alignments", ["HG00096"], False)
    assert facts["sequences"][16] == {"name": "17", "length": 81_195_210}
    assert genome.reader.line(before)["format"] == "bam"
    facts = genome.ask(
        "facts", genome.add(REAL / "calls.vcf.gz", "calls.vcf.gz"), genome.add(REAL / "calls.vcf.gz.tbi", "calls.vcf.gz.tbi")
    ).json
    assert (facts["viewer"], facts["samples"], facts["indexed"]) == ("variants", ["HG001"], True)
    assert genome.reader.line(before + 1)["format"] == "vcf"


STEPS = ["50M", "10S20M5I25M", "20M30D20M", "10M2000N40M", "5H10=1X30=4S", "25M3P25M", "1M1D1M1I1M"]


def write(path: Path, count: int = 4_000, length: int = 40_000, seed: int = 1, index: str = "bai") -> None:
    """Reads with each kind of a step, and with each mark that takes a read out."""
    chance = random.Random(seed)
    header = pysam.AlignmentHeader.from_dict(
        {"HD": {"VN": "1.6", "SO": "coordinate"}, "SQ": [{"SN": "a", "LN": length}, {"SN": "b", "LN": length}]}
    )
    reads = sorted((chance.randrange(2), chance.randrange(length - 2_100), at) for at in range(count))
    with pysam.AlignmentFile(str(path), "wb", header=header) as file:
        for sequence, first, at in reads:
            one = pysam.AlignedSegment(header)
            one.query_name, one.cigarstring, one.reference_id, one.reference_start = f"r{at}", chance.choice(STEPS), sequence, first
            one.query_sequence = "".join(chance.choices("ACGT", k=one.infer_query_length()))
            one.flag, one.mapping_quality = chance.choice([0, 0, 0, 16, 0x400, 0x100, 0x200, 0x800]), chance.randrange(61)
            file.write(one)
    if index:
        pysam.index(*(["-c"] if index == "csi" else []), str(path))


@pytest.mark.parametrize("index", ["bai", "csi", ""])
def test_each_kind_of_a_step(genome: Genome, index: str) -> None:
    path = genome.folder / "made.bam"
    write(path, index=index)
    names = [path.name, *([f"{path.name}.{index}"] if index else [])]
    places = [("a", 1, 40_000), ("b", 16_300, 16_500), ("a", 32_768, 32_769), ("a", 16_385, 16_385), ("b", 39_990, 40_000)]
    told = genome.coverage(*names, places=places, quality=10, depth=3)
    if not index:
        pysam.index(str(path))
    for place, one in zip(places, told, strict=True):
        check(one, path, place, 10, 3)
    with pysam.AlignmentFile(str(path)) as file:
        marked = sum(bool(one.flag & 0x704) for one in file.fetch("a"))
        low = sum(not one.flag & 0x704 and one.mapping_quality < 10 for one in file.fetch("a"))
    assert (told[0]["leftOut"], told[0]["lowQuality"]) == (marked, low)


def test_an_index_reads_only_its_part(genome: Genome) -> None:
    path = genome.folder / "large.bam"
    write(path, count=120_000, length=4_000_000)
    before = genome.reader.next_line()
    genome.coverage("large.bam", "large.bam.bai", places=[("b", 2_000_000, 2_000_200)])
    assert genome.reader.line(before)["storage_bytes"] < path.stat().st_size / 2


def test_places_that_the_file_does_not_have(genome: Genome) -> None:
    name = genome.add(REAL / "exome.bam", "exome.bam")
    ask = {"quality": 0, "depth": 1}
    assert genome.ask("coverage", name, places=[("chr17", 1, 2)], **ask).refusal == NOT_FOUND
    assert genome.ask("coverage", name, places=[("17", 1, 90_000_000)], **ask).refusal == (422, "too-large")
    assert genome.ask("coverage", name, places=[("17", 81_195_210, 81_195_211)], **ask).refusal == (400, "bad_request")
    assert genome.ask("coverage", name, places=[("17", 9, 8)], **ask).refusal == (400, "bad_request")
    assert genome.ask("coverage", name, places=[("17", 0, 8)], **ask).refusal == (400, "bad_request")
    assert genome.ask("variants", name, places=[("17", 1, 8)], samples=[]).refusal == NOT_FOUND


@pytest.mark.parametrize("is_indexed", [True, False])
def test_a_damaged_alignment(genome: Genome, is_indexed: bool) -> None:
    path = genome.folder / "made.bam"
    write(path)
    whole = path.read_bytes()
    names = ["made.bam", *(["made.bam.bai"] if is_indexed else [])]

    def refusal(data: bytes) -> tuple[int, Any]:
        path.write_bytes(data)
        return genome.ask("coverage", *names, places=[("a", 1, 40_000)], quality=0, depth=1).refusal

    assert refusal(whole[: len(whole) // 2]) == UNSUPPORTED
    # Without its last block, a file can be cut between two others.
    assert refusal(whole[:-28]) == UNSUPPORTED
    damaged = bytearray(whole)
    damaged[len(whole) // 3] ^= 0xFF
    assert refusal(bytes(damaged)) == UNSUPPORTED


def test_the_index_of_another_file(genome: Genome) -> None:
    write(genome.folder / "one.bam", seed=1)
    write(genome.folder / "two.bam", seed=2)
    answer = genome.ask("coverage", "one.bam", "two.bam.bai", places=[("b", 30_000, 40_000)], quality=0, depth=1)
    assert answer.refusal == UNSUPPORTED
    (genome.folder / "bad.bai").write_bytes(b"BAI\1" + b"\xff" * 40)
    assert genome.ask("coverage", "one.bam", "bad.bai", places=[("b", 1, 9)], quality=0, depth=1).refusal == UNSUPPORTED


def test_the_facts_of_another_file_beside_an_index(genome: Genome) -> None:
    write(genome.folder / "one.bam")
    alone = genome.ask("facts", "by_cell.h5ad")
    assert alone.status == 200
    assert genome.ask("facts", "by_cell.h5ad", "one.bam.bai").json == alone.json


@pytest.mark.parametrize("wrong", ["after its block", "no byte"])
def test_an_index_with_wrong_places(genome: Genome, wrong: str) -> None:
    """Such a place has no record, and the coverage would look like 0."""
    write(genome.folder / "one.bam")
    index = bytearray((genome.folder / "one.bam.bai").read_bytes())
    at = 8
    for _ in range(2):
        [bins] = struct.unpack_from("<i", index, at)
        at += 4
        for _ in range(bins):
            number, chunks = struct.unpack_from("<Ii", index, at)
            for start in range(at + 8, at + 8 + 16 * chunks, 16) if number < 37_449 else ():
                place, end = struct.unpack_from("<2Q", index, start)
                struct.pack_into("<Q", index, start, place | 0xFFFF if wrong == "after its block" else end)
            at += 8 + 16 * chunks
        [windows] = struct.unpack_from("<i", index, at)
        at += 4 + 8 * windows
    (genome.folder / "wrong.bai").write_bytes(index)
    assert genome.ask("coverage", "one.bam", "wrong.bai", places=[("a", 1, 40_000)], quality=0, depth=1).refusal == UNSUPPORTED


def calls(folder: Path, name: str, places: list[tuple[str, int]], head: str = "") -> list[str]:
    """A VCF with its index, and with a head that names no sequence when `head` does not."""
    lines = ["##fileformat=VCFv4.2", *([head] if head else []), "#CHROM\tPOS\tID\tREF\tALT\tQUAL\tFILTER\tINFO"]
    (folder / name).write_text("\n".join([*lines, *(f"{one}\t{at}\t.\tA\tC\t9\tPASS\t." for one, at in places)]) + "\n")
    pysam.tabix_index(str(folder / name), preset="vcf", force=True)
    return [f"{name}.gz", f"{name}.gz.tbi"]


def test_an_old_index_of_variants(genome: Genome) -> None:
    """The file got more lines after its index, thus the new sequence is not in the index."""
    old = calls(genome.folder, "old.vcf", [("1", 10), ("1", 20)])
    new = calls(genome.folder, "new.vcf", [("1", 10), ("1", 20), ("2", 30)])
    assert genome.variants(*new, places=[("2", 1, 100)])["places"][0]["variants"] == 1
    for place in (("2", 1, 100), ("1", 1, 100)):
        assert genome.ask("variants", new[0], old[1], places=[place], samples=[]).refusal == UNSUPPORTED


def test_an_index_with_no_record(genome: Genome) -> None:
    names = calls(genome.folder, "none.vcf", [], "##contig=<ID=1,length=1000>")
    assert genome.variants(*names, places=[("1", 1, 100)])["places"][0]["variants"] == 0
    write(genome.folder / "none.bam", count=0)
    assert genome.coverage("none.bam", "none.bam.bai", places=[("a", 1, 100)])[0]["reads"] == 0


def test_a_head_that_names_no_sequence(genome: Genome) -> None:
    names = calls(genome.folder, "bare.vcf", [("17", 10), ("X", 20)])
    for grant in (names, names[:1]):
        assert genome.ask("facts", *grant).json["sequences"] == [{"name": "17", "length": None}, {"name": "X", "length": None}]


def test_a_read_with_its_steps_in_a_tag(genome: Genome) -> None:
    """A read with more than 65,535 steps has two that are not real, thus its bases would be a gap."""
    path = genome.folder / "long.bam"
    header = pysam.AlignmentHeader.from_dict({"SQ": [{"SN": "a", "LN": 200_000}]})
    with pysam.AlignmentFile(str(path), "wb", header=header) as file:
        one = pysam.AlignedSegment(header)
        one.query_name, one.cigartuples, one.reference_id, one.reference_start = "r", [(0, 1), (1, 1)] * 33_000, 0, 0
        one.query_sequence, one.flag, one.mapping_quality = "A" * 66_000, 0, 60
        file.write(one)
    assert genome.ask("coverage", "long.bam", places=[("a", 1, 9)], quality=0, depth=1).refusal == UNSUPPORTED


@pytest.mark.parametrize("form", ["indexed", "packed", "plain"])
def test_the_variants_of_a_real_file(genome: Genome, form: str) -> None:
    source = REAL / "calls.vcf.gz"
    names = [genome.add(source, "calls.vcf.gz")]
    if form == "indexed":
        names.append(genome.add(REAL / "calls.vcf.gz.tbi", "calls.vcf.gz.tbi"))
    if form == "plain":
        (genome.folder / "calls.vcf").write_bytes(gzip.decompress(source.read_bytes()))
        names = ["calls.vcf"]
    places = [("chr17", 7_600_000, 7_760_000), ("chr17", 7_668_402, 7_687_550), ("chr17", 1, 100), ("chr2", 1, 100), ("none", 1, 100)]
    told = genome.variants(*names, places=places)
    with pysam.VariantFile(str(source)) as file:
        records = list(file.fetch("chr17", 7_599_999, 7_760_000))
    assert len(records) > 50
    assert [one["variants"] for one in told["places"]] == [len(records), sum(7_668_402 <= one.pos <= 7_687_550 for one in records), 0, 0, 0]
    snvs = sum(len(one.ref) == 1 and all(len(alt) == 1 for alt in one.alts or ()) for one in records)
    assert (told["places"][0]["snvs"], told["places"][0]["indels"]) == (snvs, len(records) - snvs)
    for one, record in zip(told["variants"], records, strict=True):
        sample = record.samples["HG001"]
        assert (one["position"], one["ref"], one["alts"], one["quality"]) == (record.pos, record.ref, list(record.alts or ()), record.qual)
        mine = one["samples"]["HG001"]
        assert (mine["depth"], mine["quality"]) == (sample.get("DP"), sample.get("GQ"))
        assert mine["genotype"] == ("|" if sample.phased else "/").join(str(allele) for allele in sample["GT"])


HEAD = "##fileformat=VCFv4.2\n##contig=<ID=1,length=1000>\n#CHROM\tPOS\tID\tREF\tALT\tQUAL\tFILTER\tINFO\tFORMAT\tx\ty\tz\n"
LINES = [
    "1\t10\trs1\tA\tC\t50\tPASS\t.\tGT:AD:DP:GQ\t0/1:5,6:11:99\t1|1:0,9:9:30\t./.:.:.:.",
    "1\t20\t.\tATG\tA\t.\tlowq\t.\tGT\t0/0\t0/1\t1",
    "1\t30\t.\tN\t<DEL>\t.\t.\tEND=60;SVTYPE=DEL\tGT\t0/1\t0/0\t0/0",
    "1\t70\t.\tG\t<NON_REF>\t.\t.\tEND=90\tGT:DP\t0/0:30\t0/0:20\t0/0:9",
]


WRONG_QUALITIES = [f"1\t20\t.\tA\tC\t{one}\tPASS\t.\tGT\t0/1\t0/1\t0/1" for one in ("high", "nan", "inf")]


def test_many_samples(genome: Genome) -> None:
    (genome.folder / "study.vcf").write_text(HEAD + "\n".join(LINES))
    told = genome.variants("study.vcf", places=[("1", 1, 100), ("1", 22, 22), ("1", 50, 55), ("1", 80, 80)], samples=("y",))
    names = ("variants", "passing", "refused", "snvs", "indels", "others", "referenceRecords")
    assert [tuple(one[name] for name in names) for one in told["places"]] == [
        (3, 1, 1, 1, 1, 1, 1),
        (1, 0, 1, 0, 1, 0, 0),
        (1, 0, 0, 0, 0, 1, 0),
        (0, 0, 0, 0, 0, 0, 1),
    ]
    first, second, third = told["variants"]
    assert first["samples"] == {"y": {"genotype": "1|1", "depth": 9, "quality": 30, "alleleDepths": [0, 9]}}
    assert first["genotypes"] == {"reference": 0, "one": 1, "all": 1, "missing": 1}
    assert second["genotypes"] == {"reference": 1, "one": 1, "all": 1, "missing": 0}
    assert (first["places"], second["places"], third["places"], third["kind"]) == ([0], [0, 1], [0, 2], "other")
    assert [len(genome.variants("study.vcf", places=[("1", 1, 100)], limit=2)["variants"]), told["places"][0]["variants"]] == [2, 3]
    assert genome.ask("variants", "study.vcf", places=[("1", 1, 9)], samples=["nobody"]).refusal == NOT_FOUND


@pytest.mark.parametrize(
    "line", ["1\t10\t.\tA\tC\t50\tPASS\t.\tGT\t0/1", "1\tten\t.\tA\tC\t50\tPASS\t.\tGT\t0/1\t0/1\t0/1", "1\t10", *WRONG_QUALITIES]
)
def test_a_damaged_line(genome: Genome, line: str) -> None:
    (genome.folder / "study.vcf").write_text(f"{HEAD}{LINES[0]}\n{line}\n")
    # The answer lists only the first line, and it counts each one.
    assert genome.ask("variants", "study.vcf", places=[("1", 1, 100)], samples=[], limit=1).refusal == UNSUPPORTED


def test_a_long_allele_is_cut_with_a_mark(genome: Genome) -> None:
    (genome.folder / "study.vcf").write_text(HEAD + f"1\t10\t.\tA\t{'ACGT' * 100}\t50\tPASS\t.\tGT\t0/1\t0/1\t0/1\n")
    [one] = genome.variants("study.vcf", places=[("1", 1, 100)])["variants"]
    assert one["alts"] == [("ACGT" * 25)[:93] + "… (cut)"]
