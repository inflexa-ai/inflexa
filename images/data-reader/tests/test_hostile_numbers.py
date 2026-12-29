"""Broken BAM, VCF, NIfTI, and DICOM files, with their indexes and masks. Each gives an answer of the contract, and no file stops the reads
of another one."""

import random
from collections.abc import Callable
from pathlib import Path
from typing import Any, NamedTuple

import nibabel as nib
import pytest
from pydicom.uid import ExplicitVRLittleEndian, RLELossless

from tests.client import Reader
from tests.host import Host
from tests.test_genome import EXON_2, REAL, write
from tests.test_volumes import AFFINE, labels, numbers, segments, slices, stored

REFUSALS = {(404, "not_found"), (422, "unsupported"), (422, "too-large"), (400, "bad_request")}


def _shape(height: float) -> dict[str, Any]:
    return {"plane": "axial", "corners": [[-900, -900, height], [900, -900, height], [0, 900, height]], "through": None}


class Form(NamedTuple):
    # Writes the good files into a folder, and gives their names in the order of a grant.
    write: Callable[[Path], list[str]]
    # The place of the file to break among them.
    broken: int
    read: dict[str, Any]
    # Whether the format has a checksum for each byte of the content, thus a wrong one can never pass as an answer.
    is_checked: bool


def _coverage(name: str, first: int, last: int) -> dict[str, Any]:
    return {"kind": "coverage", "places": [{"sequence": name, "from": first, "to": last}], "quality": 0, "depth": 20}


def _volume(**asked: Any) -> dict[str, Any]:
    return {"kind": "volume", "mask": False, "shape": None, "by": "piece", "labels": [], **asked}


def _genome(*names: str) -> Callable[[Path], list[str]]:
    def files(folder: Path) -> list[str]:
        for name in names:
            (folder / name).write_bytes((REAL / name).read_bytes())
        return list(names)

    return files


def _made(index: str) -> Callable[[Path], list[str]]:
    def files(folder: Path) -> list[str]:
        write(folder / "made.bam", count=1_500, index=index)
        return ["made.bam", f"made.bam.{index}"]

    return files


def _plain(folder: Path) -> list[str]:
    lines = ["##fileformat=VCFv4.2", "##contig=<ID=1,length=5000>", "#CHROM\tPOS\tID\tREF\tALT\tQUAL\tFILTER\tINFO\tFORMAT\tone\ttwo"]
    lines += [f"1\t{at}\t.\tA\tG,AT\t{at}\tPASS\tEND={at + 3}\tGT:DP:AD\t0/1:9:4,5,0\t1|2:7:0,3,4" for at in range(10, 900, 7)]
    (folder / "plain.vcf").write_text("\n".join(lines) + "\n")
    return ["plain.vcf"]


def _nifti(name: str, kind: Any) -> Callable[[Path], list[str]]:
    def files(folder: Path) -> list[str]:
        nib.save(kind(numbers(), AFFINE), folder / name)
        nib.save(kind(labels(), AFFINE), folder / f"mask-{name}")
        return [name, f"mask-{name}"]

    return files


def _series(form: Any, kind: str = "") -> Callable[[Path], list[str]]:
    def files(folder: Path) -> list[str]:
        series = slices(stored()[:6], form)
        for at, one in enumerate(series):
            one.save_as(folder / f"{at}.dcm", enforce_file_format=True)
        names = [f"{at}.dcm" for at in range(len(series))]
        if kind:
            masks = (stored()[:6] > 300)[..., None]
            segments(series, masks.astype("u1"), kind=kind).save_as(folder / "mask.dcm")
            names.append("mask.dcm")
        return names

    return files


FORMS = {
    "bam": Form(_genome("exome.bam", "exome.bam.bai"), 0, _coverage(*EXON_2), True),
    "bam with no index": Form(_genome("exome.bam"), 0, _coverage(*EXON_2), True),
    "bai": Form(_made("bai"), 1, _coverage("b", 1, 40_000), False),
    "csi": Form(_made("csi"), 1, _coverage("b", 1, 40_000), True),
    "vcf.gz": Form(
        _genome("calls.vcf.gz", "calls.vcf.gz.tbi"),
        0,
        {"kind": "variants", "places": [{"sequence": "chr17", "from": 1, "to": 80_000_000}], "samples": []},
        True,
    ),
    "tbi": Form(
        _genome("calls.vcf.gz", "calls.vcf.gz.tbi"),
        1,
        {"kind": "variants", "places": [{"sequence": "chr17", "from": 7_600_000, "to": 7_700_000}], "samples": []},
        True,
    ),
    "vcf": Form(_plain, 0, {"kind": "variants", "places": [{"sequence": "1", "from": 1, "to": 5_000}], "samples": ["two"]}, False),
    "nii": Form(_nifti("volume.nii", nib.Nifti1Image), 0, _volume(mask=True), False),
    "nii of version 2": Form(_nifti("volume.nii", nib.Nifti2Image), 0, _volume(shape=_shape(60)), False),
    "nii.gz": Form(_nifti("volume.nii.gz", nib.Nifti1Image), 0, _volume(mask=True), True),
    "nii.gz of a part": Form(_nifti("volume.nii.gz", nib.Nifti1Image), 0, _volume(shape=_shape(60)), True),
    "mask in nii": Form(_nifti("volume.nii", nib.Nifti1Image), 1, _volume(mask=True), False),
    "mask in nii.gz": Form(_nifti("volume.nii.gz", nib.Nifti1Image), 1, _volume(mask=True), True),
    "dcm": Form(_series(ExplicitVRLittleEndian), 3, _volume(shape=_shape(96)), False),
    "dcm in RLE": Form(_series(RLELossless), 3, _volume(shape=_shape(96)), False),
    "seg": Form(_series(ExplicitVRLittleEndian, "BINARY"), 6, _volume(mask=True), False),
    "seg of shares": Form(_series(ExplicitVRLittleEndian, "FRACTIONAL"), 6, _volume(mask=True), False),
}


@pytest.mark.parametrize("name", FORMS)
def test_wrong_bytes(reader: Reader, host: Host, files: Path, name: str) -> None:
    form = FORMS[name]
    before = set(files.iterdir())
    try:
        names = form.write(files)
        if not form.read.get("mask") and len(names) == 2 and names[1].startswith("mask"):
            names = names[:1]
        good = reader.read(host.grant(*names), limit=500, **form.read)
        assert good.status == 200, good.json
        path = files / names[form.broken]
        data, chance = path.read_bytes(), random.Random(name)
        for turn in range(40):
            wrong = bytearray(data if turn % 8 else data[: chance.randrange(len(data))])
            for _ in range(chance.choice([1, 4, 40]) if turn % 8 else 0):
                # Most of the structure is at the start of these files.
                at = chance.randrange(min(len(wrong), chance.choice([400, 4_000, len(wrong)])))
                wrong[at] = chance.choice([0, 1, 0x7F, 0xFF, chance.randrange(256)])
            path.write_bytes(wrong)
            grant = host.grant(*names)
            for read in ({"kind": "facts"}, form.read):
                answer = reader.read(grant, limit=500, **read)
                assert answer.status == 200 or answer.refusal in REFUSALS, (turn, answer.json)
            assert not form.is_checked or answer.status != 200 or answer.json == good.json, turn
        path.write_bytes(data)
        assert reader.read(host.grant(*names), limit=500, **form.read).json == good.json
    finally:
        for left in set(files.iterdir()) - before:
            left.unlink()
