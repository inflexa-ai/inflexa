"""The volume of a DICOM series, one file for each slice or one file with all of them, and the masks that DICOM has (SEG).

The pixels must be plain, or in the RLE of DICOM. The other packed forms need libraries in C that the reader does not have.
"""

import io
import re
from collections.abc import Iterator, Sequence
from typing import Any, NamedTuple

import numpy as np
from pydicom import dcmread
from pydicom.dataset import Dataset, FileDataset
from pydicom.pixels.decoders.rle import _rle_decode_frame
from pydicom.uid import UID

from data_reader.errors import ReadError
from data_reader.hdf5 import Array
from data_reader.limits import MASK_BYTES, SLICE_HEAD_BYTES
from data_reader.remote import Range, Remote
from data_reader.short import short
from data_reader.volume import Layer, Mask, cropped, in_pieces, only

_MARK = b"DICM"
_LITTLE, _LITTLE_NAMED, _BIG = "1.2.840.10008.1.2", "1.2.840.10008.1.2.1", "1.2.840.10008.1.2.2"
_RLE = "1.2.840.10008.1.2.5"
# Only the name, because the library also unpacks a file whose element has another kind or a padding.
_DEFLATED = b"1.2.840.10008.1.2.1.99"
_SEGMENTS, _LABELS = "1.2.840.10008.5.1.4.1.1.66.4", "1.2.840.10008.5.1.4.1.1.66.7"
_PHOTOS = ("LABEL", "OVERVIEW")
_FRAMES = 20_000
_NO_LENGTH = 0xFFFF_FFFF
# The mm by which two gaps between slices can differ, as in the viewer.
_GAP = 0.2
# The part of a voxel by which two slices of one series can differ, because a header writes its numbers as short texts.
_SAME = 1e-3
# The part of a step by which the frames of a mask can differ from the declared one.
_STEP = 0.01
_NUMBER = re.compile(r"[0-9]+")
# DICOM counts to the left and to the back.
_TO_RAS = np.array([-1.0, -1.0, 1.0])


def is_dicom(remote: Remote, file: Range) -> bool:
    remote.seek(file[0] + 128)
    return file[1] - file[0] > 132 and remote.read(4) == _MARK


class _Frame(NamedTuple):
    head: FileDataset
    file: Range
    # Its place in the file, from 0.
    number: int
    # The first voxel, the steps to the next column and to the next row, in mm in RAS.
    origin: Array
    steps: Array
    slope: float
    more: float


def _heads(remote: Remote, files: Sequence[Range]) -> list[tuple[FileDataset, Range]]:
    """The header of each file, and the place of its pixels."""
    found: dict[int, tuple[FileDataset, Range]] = {}
    size = SLICE_HEAD_BYTES
    while len(found) < len(files):
        waiting = [at for at in range(len(files)) if at not in found]
        remote.plan([(files[at][0], min(files[at][1], files[at][0] + size)) for at in waiting])
        for at in waiting:
            start, end = files[at]
            remote.seek(start)
            data = remote.read(min(size, end - start))
            # The library unpacks a whole file in this form before it reads the first element.
            if _DEFLATED in data:
                raise ReadError("unsupported", "compression")
            held = io.BytesIO(data)
            try:
                head = dcmread(held, stop_before_pixels=True)
            except Exception:
                if len(data) == end - start:
                    raise
                continue
            # A header that ends with the bytes looks whole. After a whole one, the element of the pixels comes.
            pixels = _pixels(data, held.tell(), head)
            if pixels is None and len(data) == end - start:
                raise ReadError("unsupported", "layout")
            if pixels is not None:
                place, length = pixels
                # Only packed pixels can have no length, and their items tell their end.
                is_open = length == _NO_LENGTH and str(head.file_meta.TransferSyntaxUID) == _RLE
                found[at] = head, (start + place, end if is_open else start + place + length)
                if found[at][1][1] > end:
                    raise ReadError("unsupported", "layout")
        size *= 8
    return [found[at] for at in range(len(files))]


def _pixels(data: bytes, at: int, head: FileDataset) -> tuple[int, int] | None:
    """The place of the content of the pixels and its length, or None when the bytes end before it."""
    form = str(head.file_meta.TransferSyntaxUID)
    tag = b"\x7f\xe0\x00\x10" if form == _BIG else b"\xe0\x7f\x10\x00"
    if data[at : at + 4] != tag or at + 12 > len(data):
        return None
    # With another kind, the length would have another place.
    if form != _LITTLE and data[at + 4 : at + 6] not in (b"OB", b"OW"):
        raise ReadError("unsupported", "layout")
    at += 8 if form == _LITTLE else 12
    return at, int.from_bytes(data[at - 4 : at], "big" if form == _BIG else "little")


def _numbers(value: Any, count: int) -> Array:
    numbers = np.array([float(one) for one in value], "f8") if value is not None else np.zeros(0)
    if len(numbers) != count or not np.isfinite(numbers).all():
        raise ReadError("unsupported", "layout")
    return numbers


def _group(name: str, *sets: Dataset | None) -> Dataset | None:
    """The first item of a sequence, from the first of the sets that has it."""
    return next((one[name][0] for one in sets if one is not None and name in one and len(one[name].value)), None)


def _frames(head: FileDataset, file: Range) -> list[_Frame]:
    count = int(head.get("NumberOfFrames") or 1)
    if not 1 <= count <= _FRAMES or int(head.get("SamplesPerPixel", 1)) != 1:
        raise ReadError("unsupported", "layout")
    own = head.get("PerFrameFunctionalGroupsSequence")
    if own is None and count > 1:
        raise ReadError("unsupported", "layout")
    shared = _group("SharedFunctionalGroupsSequence", head)
    if own is not None and len(own) != count:
        raise ReadError("unsupported", "layout")
    frames = []
    for number in range(count):
        mine = None if own is None else own[number]
        position = head if mine is None else _group("PlanePositionSequence", mine, shared)
        orientation = head if mine is None else _group("PlaneOrientationSequence", mine, shared)
        measures = head if mine is None else _group("PixelMeasuresSequence", mine, shared)
        scale = head if mine is None else _group("PixelValueTransformationSequence", mine, shared)
        if position is None or orientation is None or measures is None:
            raise ReadError("unsupported", "layout")
        ways = _numbers(orientation.get("ImageOrientationPatient"), 6).reshape(2, 3)
        between_rows, between_columns = _numbers(measures.get("PixelSpacing"), 2)
        slope = 1.0 if scale is None else float(scale.get("RescaleSlope") or 1)
        more = 0.0 if scale is None else float(scale.get("RescaleIntercept") or 0)
        origin = _numbers(position.get("ImagePositionPatient"), 3) * _TO_RAS
        steps = ways * np.array([[between_columns], [between_rows]]) * _TO_RAS
        frames.append(_Frame(head, file, number, origin, steps, slope, more))
    return frames


class _Pixels:
    """The pixels of one file, a frame at a time."""

    def __init__(self, remote: Remote, head: FileDataset, place: Range) -> None:
        self._remote = remote
        self.form = str(head.file_meta.TransferSyntaxUID)
        self.rows, self.columns = int(head.Rows), int(head.Columns)
        self.bits, self.stored = int(head.BitsAllocated), int(head.BitsStored)
        self.is_signed = int(head.get("PixelRepresentation", 0)) == 1
        self.count = int(head.get("NumberOfFrames") or 1)
        self._start, self._end = place
        plain = self.form in (_LITTLE, _LITTLE_NAMED, _BIG)
        if (not plain and self.form != _RLE) or self.bits not in (1, 8, 16, 32) or not self.rows or not self.columns:
            raise ReadError("unsupported", "compression")
        if int(head.get("HighBit", self.stored - 1)) != self.stored - 1 or not 1 <= self.stored <= self.bits:
            raise ReadError("unsupported", "layout")
        self.size = self.rows * self.columns * self.bits
        if plain and self._start + -(-self.size * self.count // 8) > self._end:
            raise ReadError("unsupported", "layout")
        self._items: list[Range] | None = None

    def range(self, number: int) -> Range:
        """The bytes with a frame. A frame of bits can start inside of a byte."""
        if self.form == _RLE:
            return self._items_of()[number]
        return self._start + number * self.size // 8, self._start + -(-(number + 1) * self.size // 8)

    def _items_of(self) -> list[Range]:
        if self._items is None:
            items: list[Range] = []
            at = self._start
            # The first item is the table of the frames.
            while len(items) <= self.count:
                self._remote.seek(at)
                head = self._remote.read(8)
                length = int.from_bytes(head[4:], "little")
                if head[:4] != b"\xfe\xff\x00\xe0" or at + 8 + length > self._end:
                    raise ReadError("unsupported", "layout")
                items.append((at + 8, at + 8 + length))
                at += 8 + length
            self._items = items[1:]
        return self._items

    def frame(self, number: int) -> Array:
        start, end = self.range(number)
        self._remote.seek(start)
        data = self._remote.read(end - start)
        if self.bits == 1:
            first = number * self.size % 8
            bits = np.unpackbits(np.frombuffer(data, "u1"), bitorder="little")
            return bits[first : first + self.size].reshape(self.rows, self.columns)
        order = ">" if self.form == _BIG else "<"
        if self.form == _RLE:
            data = bytes(_rle_decode_frame(data, self.rows, self.columns, 1, self.bits))
        values = np.frombuffer(data, f"{order}u{self.bits // 8}").reshape(self.rows, self.columns)
        if self.stored < self.bits or self.is_signed:
            # The bits above the stored ones can hold something else.
            values = values.astype("i8") & ((1 << self.stored) - 1)
            if self.is_signed:
                values = np.where(values >> (self.stored - 1), values - (1 << self.stored), values)
        return np.asarray(values)

    def scaled(self, frame: _Frame) -> Array:
        """The values of a frame in their unit. The usual whole numbers stay whole, because they take half of the memory of the others."""
        values, slope, more = self.frame(frame.number), frame.slope, frame.more
        if self.bits <= 16 and all(one.is_integer() and abs(one) < 1 << 15 for one in (slope, more)):
            return np.asarray(values.astype("i4") * int(slope) + int(more))
        return np.asarray(values * slope + more, "f8")


class Series:
    format = "dicom"

    def __init__(self, remote: Remote, files: Sequence[Range]) -> None:
        self._remote = remote
        heads = _heads(remote, files)
        first = heads[0][0]
        self.frame: str | None = _frame_of(first)
        if len({(str(head.get("SeriesInstanceUID")), _frame_of(head)) for head, _ in heads}) != 1:
            raise ReadError("unsupported", "layout")
        if first.get("SOPClassUID") in (_SEGMENTS, _LABELS):
            raise ReadError("unsupported", "layout")
        # The label of a slide can have the name of a patient, thus no answer has a photo of it.
        if any(_is_photo(head) for head, _ in heads):
            raise ReadError("unsupported", "layout")
        self._pixels = {file: _Pixels(remote, head, place) for (head, place), file in zip(heads, files, strict=True)}
        frames = [frame for (head, _), file in zip(heads, files, strict=True) for frame in _frames(head, file)]
        self._frames, self.affine = _stack(frames, float(first.get("SliceThickness") or 0))
        [(rows, columns)] = {(one.rows, one.columns) for one in self._pixels.values()}
        self.size = (columns, rows, len(frames))
        self.window = _window(first)
        self.has_text = any(head.get("BurnedInAnnotation") == "YES" for head, _ in heads)
        units = {
            str(head.get("RescaleType") or "HU") if head.get("Modality") == "CT" else str(head.get("Units") or "") for head, _ in heads
        }
        self.unit = units.pop()[:16] or None if len(units) == 1 else None

    def slices(self, first: int, end: int) -> Iterator[tuple[int, Array]]:
        for start, stop in in_pieces(first, end):
            frames = self._frames[start:stop]
            self._remote.plan([self._pixels[one.file].range(one.number) for one in frames])
            # A name for the list would keep these frames while the next ones come.
            yield start, np.stack([self._pixels[one.file].scaled(one) for one in frames])


def _is_photo(head: FileDataset) -> bool:
    """Whether a file says that it is a photo of a slide, or that the label is in it."""
    kinds = np.atleast_1d(np.array(head.get("ImageType") or "", "U"))
    return bool(np.isin(kinds, _PHOTOS).any()) or head.get("SpecimenLabelInImage") == "YES"


def _frame_of(head: FileDataset) -> str:
    """The name of the coordinates of a file, or an empty text for none and for a wrong one. Two files with the same name tell their places
    in the same way."""
    name = UID(str(head.get("FrameOfReferenceUID") or ""))
    return str(name) if name.is_valid else ""


def _window(head: FileDataset) -> tuple[float, float] | None:
    """The first window that a file names, by its middle and its width."""
    shared, own = _group("SharedFunctionalGroupsSequence", head), _group("PerFrameFunctionalGroupsSequence", head)
    told = head if "WindowCenter" in head else _group("FrameVOILUTSequence", own, shared)
    # A middle of 0 is a window too.
    if told is None or any(told.get(name) in (None, "") for name in ("WindowCenter", "WindowWidth")):
        return None
    middle, width = (float(np.ravel(told[name].value)[0]) for name in ("WindowCenter", "WindowWidth"))
    return (middle - width / 2, middle + width / 2) if np.isfinite([middle, width]).all() and width > 0 else None


def _steps(frames: Sequence[_Frame]) -> tuple[Array, Array]:
    """The steps in the plane of all slices, and the way across it."""
    steps = frames[0].steps
    if any(np.abs(one.steps - steps).max() > _SAME * np.abs(steps).max() for one in frames):
        raise ReadError("unsupported", "layout")
    return steps, np.cross(*(step / np.linalg.norm(step) for step in steps))


def _stack(frames: list[_Frame], thickness: float) -> tuple[list[_Frame], Array]:
    """The slices in their order in the patient, and the place of their voxels. They must be one block with even gaps."""
    steps, normal = _steps(frames)
    frames = sorted(frames, key=lambda one: float(one.origin @ normal))
    affine = np.eye(4)
    affine[:3, 0], affine[:3, 1], affine[:3, 3] = steps[0], steps[1], frames[0].origin
    if len(frames) == 1:
        if thickness <= 0:
            raise ReadError("unsupported", "layout")
        affine[:3, 2] = normal * thickness
        return frames, affine
    gaps = np.diff([one.origin @ normal for one in frames])
    if gaps.min() <= 0 or gaps.max() - gaps.min() > min(_GAP, gaps.min() / 2):
        raise ReadError("unsupported", "layout")
    affine[:3, 2] = (frames[-1].origin - frames[0].origin) / (len(frames) - 1)
    return frames, affine


def mask_of(remote: Remote, file: Range, asked: Sequence[int], scan_frame: str | None) -> Mask:
    """The segments of a SEG file, only the asked ones, or each one for none. Two of them can share a voxel, thus each one is a
    layer of its own. `scan_frame` names the coordinates of a scan in DICOM. When it is empty, nothing tells that the two fit."""
    [(head, place)] = _heads(remote, [file])
    kind = str(head.get("SOPClassUID"))
    if kind not in (_SEGMENTS, _LABELS) or scan_frame == "" or scan_frame not in (None, _frame_of(head)):
        raise ReadError("unsupported", "layout")
    pixels = _Pixels(remote, head, place)
    if pixels.bits > 16:
        raise ReadError("unsupported", "layout")
    frames = _frames(head, file)
    steps, normal = _steps(frames)
    lengths = sorted(float(one.origin @ normal) for one in frames)
    shared, own = _group("SharedFunctionalGroupsSequence", head), head["PerFrameFunctionalGroupsSequence"]
    measures = _group("PixelMeasuresSequence", own[0], shared)
    gap, thickness = (
        0.0 if measures is None else abs(float(measures.get(name) or 0)) for name in ("SpacingBetweenSlices", "SliceThickness")
    )
    # Two segments can have a frame at one place, and a slice with no segment can be absent. Thus a gap between two frames can be more than
    # one step. With no declared step, the frames must touch each other.
    gaps = np.diff(lengths)
    gaps = gaps[gaps > _SAME]
    if not gap and len(gaps) and abs(gaps.min() - thickness) > _GAP / 2:
        raise ReadError("unsupported", "layout")
    gap = gap or thickness
    if gap <= 0:
        raise ReadError("unsupported", "layout")
    if len(gaps):
        # The frames tell the step more exactly than the text of the header, but never another step.
        fitted = (lengths[-1] - lengths[0]) / max(1, round((lengths[-1] - lengths[0]) / gap))
        if abs(fitted - gap) > _STEP * gap:
            raise ReadError("unsupported", "layout")
        gap = fitted
    lowest = min(frames, key=lambda one: float(one.origin @ normal))
    affine = np.eye(4)
    affine[:3, 0], affine[:3, 1], affine[:3, 2], affine[:3, 3] = steps[0], steps[1], normal * gap, lowest.origin
    held: dict[int, list[tuple[int, Array]]] = {}
    is_share = head.get("SegmentationType") == "FRACTIONAL"
    half, taken = float(head.get("MaximumFractionalValue") or 1) / 2, 0
    remote.plan([place])
    for frame in frames:
        way = (frame.origin - lowest.origin) @ normal / gap
        beside = frame.origin - lowest.origin - normal * way * gap
        if abs(way - round(way)) * gap > _GAP or np.abs(beside).max() > _GAP:
            raise ReadError("unsupported", "layout")
        label = 0
        if kind == _SEGMENTS:
            named = _group("SegmentIdentificationSequence", own[frame.number], shared)
            if named is None:
                raise ReadError("unsupported", "layout")
            label = int(named.ReferencedSegmentNumber)
            if asked and label not in asked:
                continue
        values = pixels.frame(frame.number)
        marks = values >= half if is_share else values != 0
        values = np.where(marks, label, 0) if kind == _SEGMENTS else only(values.astype("u2"), asked)
        if values.any():
            values = values.astype(np.min_scalar_type(int(values.max())))
            held.setdefault(label, []).append((round(way), values))
            if (taken := taken + values.nbytes) > MASK_BYTES:
                raise ReadError("too-large", "address_space", needed=taken)
    layers: list[Layer] = [cropped(slices) for slices in held.values()]
    names = {int(one.SegmentNumber): short(str(one.get("SegmentLabel") or "")) for one in head.get("SegmentSequence") or []}
    return Mask(layers, affine, names)
