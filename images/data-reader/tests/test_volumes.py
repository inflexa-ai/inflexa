"""The numbers of volumes. `nibabel`, `highdicom`, and `scipy` give what to compare with."""

import struct
from collections.abc import Iterator
from pathlib import Path
from typing import Any

import highdicom as hd
import nibabel as nib
import numpy as np
import pytest
from nibabel.processing import resample_from_to
from pydicom import dcmread
from pydicom.data import get_testdata_file
from pydicom.dataset import Dataset, FileMetaDataset
from pydicom.sr.codedict import codes
from pydicom.uid import (
    UID,
    CTImageStorage,
    DeflatedExplicitVRLittleEndian,
    ExplicitVRBigEndian,
    ExplicitVRLittleEndian,
    ImplicitVRLittleEndian,
    JPEG2000Lossless,
    RLELossless,
    generate_uid,
)
from scipy import ndimage

from tests.client import Answer, Reader
from tests.host import Host
from tests.image_file import Array

UNSUPPORTED = (422, "unsupported")
BAD = (400, "bad_request")
# Voxels of 0.8, 1.1, and 2.5 mm. The first axis goes to the left.
AFFINE = np.array([[-0.8, 0, 0, 30], [0, 1.1, 0, -40], [0, 0, 2.5, 5], [0, 0, 0, 1.0]])
SIZE = (40, 50, 24)
TOUCH = np.ones((3, 3, 3))


def numbers(kind: str = "i2") -> Array:
    return np.random.default_rng(5).integers(-500 if kind != "u1" else 0, 1_500 if kind != "u1" else 255, SIZE).astype(kind)


def ball(middle: tuple[float, float, float], radius: float) -> Array:
    """The voxels near a place, in voxels."""
    places = np.indices(SIZE)
    distances = np.stack([places[axis] - middle[axis] for axis in range(3)])
    held: Array = np.square(distances).sum(axis=0) <= radius**2
    return held


def labels() -> Array:
    mask = np.zeros(SIZE, "u1")
    mask[ball((10, 12, 8), 4)], mask[ball((30, 35, 16), 3)], mask[ball((12, 38, 12), 5)] = 1, 1, 7
    return mask


class Volumes:
    def __init__(self, reader: Reader, host: Host, folder: Path) -> None:
        self.reader, self.host, self.folder = reader, host, folder

    def nifti(self, name: str, values: Array, affine: Array = AFFINE, kind: Any = nib.Nifti1Image) -> str:
        nib.save(kind(values, affine), self.folder / name)
        return name

    def ask(self, *names: str, mask: bool = False, shape: Any = None, by: str = "label", labels: tuple[int, ...] = ()) -> Answer:
        return self.reader.read(self.host.grant(*names), "volume", mask=mask, shape=shape, by=by, labels=list(labels))

    def parts(self, *names: str, **asked: Any) -> list[dict[str, Any]]:
        answer = self.ask(*names, **asked)
        assert answer.status == 200, answer.json
        found: list[dict[str, Any]] = answer.json["parts"]
        return found


@pytest.fixture
def volumes(reader: Reader, host: Host, files: Path) -> Iterator[Volumes]:
    before = set(files.iterdir())
    yield Volumes(reader, host, files)
    for path in set(files.iterdir()) - before:
        path.unlink()


def check(part: dict[str, Any], values: Array) -> None:
    values = values.astype("f8")
    expected = [len(values), values.mean(), values.std(), values.min(), np.median(values), values.max()]
    np.testing.assert_allclose([part[name] for name in ("measured", "mean", "deviation", "min", "median", "max")], expected, rtol=1e-5)


@pytest.mark.parametrize("name", ["volume.nii", "volume.nii.gz"])
@pytest.mark.parametrize("kind", ["i2", "u1", "f4", "f8"])
@pytest.mark.parametrize("version", [nib.Nifti1Image, nib.Nifti2Image])
def test_the_labels_of_a_mask(volumes: Volumes, name: str, kind: str, version: Any) -> None:
    values, mask = numbers(kind), labels()
    names = volumes.nifti(name, values, kind=version), volumes.nifti("mask.nii.gz", mask)
    before = volumes.reader.next_line()
    answer = volumes.ask(*names, mask=True).json
    assert volumes.reader.line(before)["format"] == "nifti"
    assert (answer["viewer"], answer["size"], answer["isSameGrid"], answer["found"]) == ("volume", list(SIZE), True, 2)
    np.testing.assert_allclose(answer["voxel"], [0.8, 1.1, 2.5], rtol=1e-6)
    assert sorted(part["label"] for part in answer["parts"]) == [1, 7]
    for part in answer["parts"]:
        held = mask == part["label"]
        check(part, values[held])
        assert (part["voxels"], part["pieces"]) == (held.sum(), ndimage.label(held, TOUCH)[1])
        places = np.argwhere(held)
        np.testing.assert_allclose(part["volume"], held.sum() * 0.8 * 1.1 * 2.5, rtol=1e-6)
        np.testing.assert_allclose(part["box"], (np.ptp(places, axis=0) + 1) * [0.8, 1.1, 2.5], rtol=1e-6)
        np.testing.assert_allclose(part["middle"], (AFFINE @ [*(places.min(axis=0) + places.max(axis=0)) / 2, 1])[:3], atol=1e-4)
    assert [part["label"] for part in volumes.parts(*names, mask=True, labels=(7,))] == [7]


def test_a_volume_with_a_scale(volumes: Volumes) -> None:
    image = nib.Nifti1Image(numbers(), AFFINE)
    image.header.set_slope_inter(0.5, -20)
    # nibabel writes its own scale for whole numbers, thus the header changes after it.
    data = bytearray(image.to_bytes())
    data[112:120] = np.array([0.5, -20], "<f4").tobytes()
    (volumes.folder / "scaled.nii").write_bytes(data)
    [part] = volumes.parts("scaled.nii", volumes.nifti("mask.nii", labels()), mask=True, labels=(7,))
    check(part, numbers()[labels() == 7] * 0.5 - 20)


def test_the_pieces_of_a_mask(volumes: Volumes) -> None:
    mask = np.random.default_rng(2).random(SIZE) < 0.06
    values = numbers()
    names = volumes.nifti("volume.nii", values), volumes.nifti("mask.nii", mask.astype("u1") * 3)
    answer = volumes.ask(*names, mask=True, by="piece").json
    pieces, count = ndimage.label(mask, TOUCH)
    sizes = np.sort(np.bincount(pieces.ravel())[1:])[::-1]
    assert answer["found"] == count > 50
    assert [part["voxels"] for part in answer["parts"]] == sizes[:50].tolist()
    assert {part["label"] for part in answer["parts"]} == {3}
    largest = pieces == np.argmax(np.bincount(pieces.ravel())[1:]) + 1
    check(answer["parts"][0], values[largest])
    assert volumes.parts(*names, mask=True)[0]["pieces"] == count


def test_the_middle_values_have_a_bound(volumes: Volumes) -> None:
    size = (400, 400, 300)
    values = np.random.default_rng(2).integers(0, 200, size, "i4")
    mask = np.zeros(size, "u2")
    mask[:, :, :280], mask[:, :, 280:290], mask[:, :, 290:] = 300, 2, 3
    names = volumes.nifti("large.nii", values), volumes.nifti("large-mask.nii.gz", mask)
    parts = {part["label"]: part for part in volumes.parts(*names, mask=True)}
    assert (parts[300]["median"], parts[300]["measured"]) == (None, 280 * 400 * 400)
    np.testing.assert_allclose(parts[300]["mean"], values[:, :, :280].mean(), rtol=1e-6)
    check(parts[2], values[:, :, 280:290].ravel())
    check(parts[3], values[:, :, 290:].ravel())


def test_large_numbers_stay_exact(volumes: Volumes) -> None:
    """A number with 32 bits has no place for 16,777,217."""
    values = np.full(SIZE, 16_777_217)
    mask = volumes.nifti("mask.nii", np.ones(SIZE, "u1"))
    for kind in ("f8", "i4"):
        [part] = volumes.parts(volumes.nifti("large.nii", values.astype(kind)), mask, mask=True)
        assert {part[name] for name in ("mean", "min", "median", "max")} == {16_777_217}


def turned(affine: Array) -> Array:
    around = np.eye(4)
    around[:2, :2] = [[np.cos(0.2), -np.sin(0.2)], [np.sin(0.2), np.cos(0.2)]]
    return around @ affine


@pytest.mark.parametrize("affine", [AFFINE @ np.diag([2.3, 1.7, 0.6, 1]), turned(AFFINE @ np.diag([2.3, 1.7, 0.6, 1])), turned(AFFINE)])
def test_a_mask_with_other_voxels(volumes: Volumes, affine: Array) -> None:
    whole = nib.Nifti1Image(labels(), AFFINE)
    mask = np.asanyarray(resample_from_to(whole, ((45, 45, 45), affine), order=0).dataobj).astype("u1")
    back = np.asanyarray(resample_from_to(nib.Nifti1Image(mask, affine), (SIZE, AFFINE), order=0).dataobj)
    values = numbers()
    names = volumes.nifti("volume.nii.gz", values), volumes.nifti("mask.nii.gz", mask, affine)
    answer = volumes.ask(*names, mask=True).json
    assert not answer["isSameGrid"]
    assert len(answer["parts"]) == 2
    for part in answer["parts"]:
        check(part, values[back == part["label"]])
        np.testing.assert_allclose(part["volume"], (mask == part["label"]).sum() * abs(np.linalg.det(affine[:3, :3])), rtol=1e-5)


@pytest.mark.parametrize("order", ["PSR", "LAI", "SRA"])
def test_a_mask_with_turned_axes(volumes: Volumes, order: str) -> None:
    image = nib.Nifti1Image(labels(), AFFINE)
    change = nib.orientations.ornt_transform(nib.io_orientation(AFFINE), nib.orientations.axcodes2ornt(order))
    nib.save(image.as_reoriented(change), volumes.folder / "mask.nii")
    straight = volumes.parts(volumes.nifti("volume.nii", numbers()), volumes.nifti("same.nii", labels()), mask=True)
    for part, same in zip(volumes.parts("volume.nii", "mask.nii", mask=True), straight, strict=True):
        check(part, numbers()[labels() == part["label"]])
        # The sides are the ones of the patient, for each order of the voxels.
        np.testing.assert_allclose(part["box"], same["box"], rtol=1e-6)


def test_a_mask_beside_the_volume(volumes: Volumes) -> None:
    away = AFFINE.copy()
    away[0, 3] += 5_000
    [part, _] = volumes.parts(volumes.nifti("volume.nii", numbers()), volumes.nifti("mask.nii", labels(), away), mask=True)
    assert (part["measured"], part["mean"], part["voxels"] > 0) == (0, None, True)
    empty = volumes.ask("volume.nii", volumes.nifti("empty.nii", np.zeros(SIZE, "u1")), mask=True).json
    assert (empty["found"], empty["parts"]) == (0, [])


PLANES = {"sagittal": 0, "coronal": 1, "axial": 2}


@pytest.mark.parametrize("plane", list(PLANES))
def test_a_shape(volumes: Volumes, plane: str) -> None:
    values, through = numbers(), PLANES[plane]
    one, other = (axis for axis in range(3) if axis != through)
    corners = [(5.2, 4.3), (20.4, 6.1), (18.7, 19.4), (7.3, 15.6)]

    def place(corner: tuple[float, float], at: int) -> list[float]:
        spot = np.ones(4)
        spot[one], spot[other], spot[through] = *corner, at
        return [float(side) for side in (AFFINE @ spot)[:3]]

    shape = {"plane": plane, "corners": [place(corner, 9) for corner in corners], "through": place(corners[0], 11)}
    [part] = volumes.parts(volumes.nifti("volume.nii.gz", values), shape=shape)
    grid = np.indices((SIZE[one], SIZE[other])).reshape(2, -1).T
    edges = list(zip(corners, corners[1:] + corners[:1], strict=True))
    # A point in a convex shape is on the same side of each edge.
    held = [all((b[0] - a[0]) * (y - a[1]) - (b[1] - a[1]) * (x - a[0]) > 0 for a, b in edges) for x, y in grid]
    x, y = grid[held].T
    check(part, np.moveaxis(values, through, 0)[9:12, x, y].ravel())
    # One slice, and a shape beside the volume.
    assert volumes.parts("volume.nii.gz", shape={**shape, "through": None})[0]["voxels"] == len(x)
    beside = {"plane": plane, "corners": [place((x + 900, y), 9) for x, y in corners], "through": None}
    assert volumes.parts("volume.nii.gz", shape=beside) == []
    leaning = {**shape, "corners": [place(corners[0], 3), *shape["corners"][1:]]}
    assert volumes.ask("volume.nii.gz", shape=leaning).refusal == BAD


def test_the_facts_of_a_volume(volumes: Volumes) -> None:
    name = volumes.nifti("volume.nii.gz", numbers())
    facts = volumes.reader.read(volumes.host.grant(name), "facts").json
    assert (facts["viewer"], facts["size"], facts["unit"]) == ("volume", list(SIZE), None)
    assert volumes.ask(name).json["parts"] == []


def test_a_volume_that_the_reader_refuses(volumes: Volumes) -> None:
    good = volumes.nifti("volume.nii.gz", numbers())
    shares = volumes.nifti("shares.nii", np.random.default_rng(1).random(SIZE).astype("f4"))
    assert volumes.ask(good, shares, mask=True).refusal == UNSUPPORTED
    times = volumes.nifti("times.nii", np.zeros((*SIZE, 3), "i2"))
    assert volumes.ask(times).refusal == UNSUPPORTED
    data = (volumes.folder / good).read_bytes()
    (volumes.folder / "cut.nii.gz").write_bytes(data[: len(data) // 2])
    everywhere = {"plane": "axial", "corners": [[-900, -900, 60], [900, -900, 60], [0, 900, 60]], "through": None}
    assert volumes.ask("cut.nii.gz", shape=everywhere).refusal == UNSUPPORTED
    plain = nib.Nifti1Image(numbers(), AFFINE).to_bytes()
    (volumes.folder / "cut.nii").write_bytes(plain[:-10])
    assert volumes.ask("cut.nii").refusal == UNSUPPORTED
    nowhere = nib.Nifti1Image(numbers(), None)
    nowhere.header["sform_code"] = nowhere.header["qform_code"] = 0
    (volumes.folder / "nowhere.nii").write_bytes(nowhere.to_bytes())
    assert volumes.ask("nowhere.nii").refusal == UNSUPPORTED


def slices(values: Array, form: UID = ExplicitVRLittleEndian, **more: Any) -> list[Dataset]:
    """A CT with the axes of the patient. The first axis of `values` is the slice."""
    series, frame, study = generate_uid(), generate_uid(), generate_uid()
    out = []
    for at, one in enumerate(values):
        made = Dataset()
        made.file_meta = FileMetaDataset()
        made.file_meta.TransferSyntaxUID = ExplicitVRLittleEndian if form == RLELossless else form
        made.SOPClassUID = made.file_meta.MediaStorageSOPClassUID = CTImageStorage
        made.SOPInstanceUID = made.file_meta.MediaStorageSOPInstanceUID = generate_uid()
        made.SeriesInstanceUID, made.FrameOfReferenceUID, made.StudyInstanceUID, made.Modality = series, frame, study, "CT"
        made.PatientID, made.PatientName, made.PatientBirthDate, made.PatientSex, made.AccessionNumber = "p", "p", "", "", ""
        made.StudyID, made.StudyDate, made.StudyTime, made.PositionReferenceIndicator = "1", "", "", ""
        made.Rows, made.Columns, made.SamplesPerPixel, made.PhotometricInterpretation = one.shape[0], one.shape[1], 1, "MONOCHROME2"
        made.BitsAllocated, made.BitsStored, made.HighBit, made.PixelRepresentation = 16, 12, 11, 1
        made.ImageOrientationPatient, made.PixelSpacing, made.SliceThickness = [1, 0, 0, 0, 1, 0], [0.7, 0.9], 2
        made.ImagePositionPatient, made.InstanceNumber = [-20, -30, 100 - 2 * at], at + 1
        made.RescaleSlope, made.RescaleIntercept, made.RescaleType = 2, -1024, "HU"
        for name, value in more.items():
            setattr(made, name, value)
        # The bits above the stored ones are not a part of the number.
        stored = (one.astype("i2") & 0x0FFF).astype(">u2" if form == ExplicitVRBigEndian else "<u2")
        made.PixelData = stored.tobytes()
        made["PixelData"].VR = "OW"
        if form == RLELossless:
            made.compress(RLELossless)
        out.append(made)
    return out


@pytest.mark.parametrize(
    "photo",
    [{"ImageType": ["ORIGINAL", "PRIMARY", "LABEL", "NONE"]}, {"ImageType": "OVERVIEW"}, {"SpecimenLabelInImage": "YES"}],
)
def test_the_photos_of_a_dicom_slide(volumes: Volumes, photo: dict[str, Any]) -> None:
    """The kind of the image tells it, also with a place in the patient. The label can have the name of a patient."""
    names = save(volumes, slices(stored()[:3], **photo))
    assert volumes.reader.read(volumes.host.grant(*names), "facts").refusal == UNSUPPORTED
    everywhere = {"plane": "axial", "corners": [[-900, -900, 100], [900, -900, 100], [0, 900, 100]], "through": None}
    assert volumes.ask(*names, shape=everywhere).refusal == UNSUPPORTED


def save(volumes: Volumes, series: list[Dataset]) -> list[str]:
    names = []
    for at, one in enumerate(series):
        # The names of the files do not have the order of the slices.
        names.append(f"IM{(at * 7) % len(series):03}.dcm")
        one.save_as(volumes.folder / names[-1], enforce_file_format=True)
    return sorted(names)


def stored() -> Array:
    return np.random.default_rng(8).integers(-2_048, 2_048, (10, 30, 20))


def segments(series: list[Dataset], masks: Array, *, kind: str = "BINARY") -> hd.seg.Segmentation:
    """A SEG with a segment for each entry of the last axis, by the library that others write it with."""
    told = [
        hd.seg.SegmentDescription(at + 1, f"lesion {at + 1}", codes.SCT.Tissue, codes.SCT.Tissue, hd.seg.SegmentAlgorithmTypeValues.MANUAL)
        for at in range(masks.shape[-1])
    ]
    return hd.seg.Segmentation(series, masks, kind, told, generate_uid(), 1, generate_uid(), 1, "m", "m", "1", "1")


@pytest.mark.parametrize("form", [ExplicitVRLittleEndian, ImplicitVRLittleEndian, ExplicitVRBigEndian, RLELossless])
def test_a_series_with_its_segments(volumes: Volumes, form: UID) -> None:
    values = stored()
    frame = generate_uid()
    names = save(volumes, slices(values, form, FrameOfReferenceUID=frame))
    masks = np.zeros((*values.shape, 2), "u1")
    masks[2:7, 5:15, 4:12, 0] = 1
    # The second one shares voxels with the first one, and has a slice with nothing between two others.
    masks[[4, 6], 10:20, 8:16, 1] = 1
    segments(slices(values, FrameOfReferenceUID=frame), masks).save_as(volumes.folder / "seg.dcm")
    before = volumes.reader.next_line()
    answer = volumes.ask(*names, "seg.dcm", mask=True).json
    assert volumes.reader.line(before)["format"] == "dicom"
    assert (answer["size"], answer["unit"], answer["isSameGrid"]) == ([20, 30, 10], "HU", True)
    np.testing.assert_allclose(answer["voxel"], [0.9, 0.7, 2])
    assert [(part["label"], part["name"]) for part in answer["parts"]] == [(1, "lesion 1"), (2, "lesion 2")]
    for part in answer["parts"]:
        held = masks[..., part["label"] - 1] > 0
        check(part, values[held] * 2.0 - 1024)
        np.testing.assert_allclose(part["volume"], held.sum() * 0.9 * 0.7 * 2)


def test_a_long_name_of_a_segment(volumes: Volumes) -> None:
    """A model completed a name that ended with no sign to a wrong one."""
    series = slices(stored())
    names = save(volumes, series)
    made = segments(series, np.ones((*stored().shape, 1), "u1"))
    made.SegmentSequence[0].SegmentLabel = "Lesion in the upper lobe of the left lung " * 4
    made.save_as(volumes.folder / "seg.dcm")
    [part] = volumes.parts(*names, "seg.dcm", mask=True)
    assert part["name"] == "Lesion in the upper lobe of the left lung Lesion in the upper lobe of the left lung Lesion in… (cut)"


def test_a_mask_on_each_second_slice(volumes: Volumes) -> None:
    """The gaps between its frames are two steps, and the volume is still the one of its voxels."""
    values = stored()
    series = slices(values)
    names = save(volumes, series)
    masks = np.zeros((*values.shape, 1), "u1")
    masks[[2, 4, 6], 5:15, 4:12] = 1
    seg = segments(series, masks)
    seg.save_as(volumes.folder / "seg.dcm")
    measures = seg.SharedFunctionalGroupsSequence[0].PixelMeasuresSequence[0]
    assert measures.SpacingBetweenSlices == 2
    del measures.SpacingBetweenSlices
    seg.save_as(volumes.folder / "bare.dcm")
    [part] = volumes.parts(*names, "seg.dcm", mask=True)
    check(part, values[masks[..., 0] > 0] * 2.0 - 1024)
    np.testing.assert_allclose(part["volume"], 3 * 10 * 8 * 0.9 * 0.7 * 2)
    # Nothing tells the step of a grid whose frames do not touch each other.
    assert volumes.ask(*names, "bare.dcm", mask=True).refusal == UNSUPPORTED
    masks[2:7, 5:15, 4:12] = 1
    seg = segments(series, masks)
    del seg.SharedFunctionalGroupsSequence[0].PixelMeasuresSequence[0].SpacingBetweenSlices
    seg.save_as(volumes.folder / "bare.dcm")
    [part] = volumes.parts(*names, "bare.dcm", mask=True)
    np.testing.assert_allclose(part["volume"], 5 * 10 * 8 * 0.9 * 0.7 * 2)


def test_a_mask_with_a_wrong_step(volumes: Volumes) -> None:
    """Its two frames are 4 mm from each other, and no count of the declared steps of 3 mm gives that."""
    values = stored()
    series = slices(values)
    names = save(volumes, series)
    masks = np.zeros((*values.shape, 1), "u1")
    masks[[2, 4], 5:15, 4:12] = 1
    seg = segments(series, masks)
    seg.SharedFunctionalGroupsSequence[0].PixelMeasuresSequence[0].SpacingBetweenSlices = 3
    seg.save_as(volumes.folder / "seg.dcm")
    assert volumes.ask(*names, "seg.dcm", mask=True).refusal == UNSUPPORTED


def test_a_mask_in_other_coordinates(volumes: Volumes) -> None:
    """The same numbers name other places, when the frame of reference is another one."""
    values = stored()
    names = save(volumes, slices(values))
    segments(slices(values), np.ones((*values.shape, 1), "u1")).save_as(volumes.folder / "seg.dcm")
    assert volumes.ask(*names, "seg.dcm", mask=True).refusal == UNSUPPORTED
    series = slices(values)
    seg = segments(series, np.ones((*values.shape, 1), "u1"))
    for name in ("none", ""):
        for one in (*series, seg):
            one.FrameOfReferenceUID = name
        seg.save_as(volumes.folder / "seg.dcm")
        assert volumes.ask(*save(volumes, series), "seg.dcm", mask=True).refusal == UNSUPPORTED


def test_the_facts_of_a_series(volumes: Volumes) -> None:
    names = save(volumes, slices(stored()))
    assert volumes.reader.read(volumes.host.grant(*names), "facts").json["size"] == [20, 30, 10]


def test_a_series_with_a_nifti_mask(volumes: Volumes) -> None:
    values = stored()
    names = save(volumes, slices(values))
    # Column, row, and slice from the head, as RAS tells them.
    affine = np.array([[-0.9, 0, 0, 20], [0, -0.7, 0, 30], [0, 0, -2, 100], [0, 0, 0, 1.0]])
    mask = np.zeros((20, 30, 10), "u1")
    mask[3:9, 10:20, 2:5] = 1
    [part] = volumes.parts(*names, volumes.nifti("mask.nii.gz", mask, affine), mask=True)
    check(part, values[2:5, 10:20, 3:9].ravel() * 2.0 - 1024)


def test_a_series_that_is_not_one_volume(volumes: Volumes) -> None:
    values = stored()

    def refusal(series: list[Dataset]) -> tuple[int, Any]:
        for path in volumes.folder.glob("IM*.dcm"):
            path.unlink()
        return volumes.ask(*save(volumes, series)).refusal

    whole = slices(values)
    assert refusal(whole[:4] + whole[5:]) == UNSUPPORTED  # a slice is absent
    assert refusal(whole[:5] + slices(values)[5:]) == UNSUPPORTED  # two series
    assert refusal([*whole, whole[3]]) == UNSUPPORTED  # a slice two times
    leaning = slices(values)
    leaning[4].ImageOrientationPatient = [1, 0, 0, 0, 0.98, 0.199]
    assert refusal(leaning) == UNSUPPORTED
    packed = slices(values)
    packed[2].file_meta.TransferSyntaxUID = JPEG2000Lossless
    packed[2].PixelData = b"\xfe\xff\x00\xe0\0\0\0\0\xfe\xff\x00\xe0\4\0\0\0abcd\xfe\xff\xdd\xe0\0\0\0\0"
    packed[2]["PixelData"].is_undefined_length = True
    assert refusal(packed) == UNSUPPORTED


def test_a_slice_that_is_cut(volumes: Volumes) -> None:
    names = save(volumes, slices(stored()))
    path = volumes.folder / names[3]
    path.write_bytes(path.read_bytes()[:-20])
    assert volumes.ask(*names).refusal == UNSUPPORTED
    path.write_bytes(path.read_bytes()[:400])
    assert volumes.ask(*names).refusal == UNSUPPORTED


def test_pixels_that_end_before_their_count(volumes: Volumes) -> None:
    """The element after the pixels has as many bytes as the absent rows, and they are no pixels."""
    series = slices(stored())
    data = series[3].PixelData
    series[3].PixelData = data[:-200]
    series[3].add_new(0xFFFCFFFC, "OB", bytes(400))
    names = save(volumes, series)
    assert volumes.ask(*names).refusal == UNSUPPORTED
    # A kind with a short length has its length in another place.
    whole = slices(stored())
    names = save(volumes, whole)
    path = volumes.folder / names[3]
    path.write_bytes(path.read_bytes().replace(b"\xe0\x7f\x10\x00OW", b"\xe0\x7f\x10\x00US"))
    assert volumes.ask(*names).refusal == UNSUPPORTED


@pytest.mark.parametrize(
    ("kind", "padding"),
    [(b"UI", b""), (b"UI", b"\0\0"), (b"UI", b"  "), (b"LO", b""), (b"UN", b"")],
    ids=["UI", "NUL", "spaces", "LO", "UN"],
)
def test_a_deflated_file(volumes: Volumes, kind: bytes, padding: bytes) -> None:
    """The library unpacks a whole deflated file first, also when the element of its form is not the usual one."""
    real = dcmread(str(get_testdata_file("CT_small.dcm")))
    real.file_meta.TransferSyntaxUID = DeflatedExplicitVRLittleEndian
    path = volumes.folder / "deflated.dcm"
    real.save_as(path, enforce_file_format=True)
    name = DeflatedExplicitVRLittleEndian.encode()
    size = len(name) + len(padding)
    length = b"\0\0" + size.to_bytes(4, "little") if kind == b"UN" else size.to_bytes(2, "little")
    usual, other = b"\x02\0\x10\0UI\x16\0" + name, b"\x02\0\x10\0" + kind + length + name + padding
    data = path.read_bytes()
    assert data.count(usual) == 1
    [group] = struct.unpack_from("<I", data, 140)
    data = data[:140] + struct.pack("<I", group + len(other) - len(usual)) + data[144:]
    path.write_bytes(data.replace(usual, other))
    assert dcmread(path, stop_before_pixels=True).Rows == 128
    before = volumes.reader.next_line()
    assert volumes.ask("deflated.dcm").refusal == UNSUPPORTED
    # Only the refusal before the library has this reason.
    assert volumes.reader.line(before)["reason"] == "compression"


def test_a_long_header(volumes: Volumes) -> None:
    """The header of some scanners has more bytes than the first request for it."""
    values = stored()
    series = slices(values)
    series[1].add_new(0x00091010, "OB", bytes(200_000))
    series[1].add_new(0x00090010, "LO", "maker")
    names = save(volumes, series)
    assert volumes.ask(*names).json["size"] == [20, 30, 10]


def test_the_request_of_a_volume(volumes: Volumes) -> None:
    name = volumes.nifti("volume.nii", numbers())
    corners = [[0, 0, 0], [1, 0, 0], [0, 1, 0]]
    assert volumes.ask(name, name, mask=True, shape={"plane": "axial", "corners": corners, "through": None}).refusal == BAD
    assert volumes.ask(name, shape={"plane": "axial", "corners": corners[:2], "through": None}).refusal == BAD
    assert volumes.ask(name, shape={"plane": "other", "corners": corners, "through": None}).refusal == BAD
    assert volumes.ask(name, by="voxel").refusal == BAD
