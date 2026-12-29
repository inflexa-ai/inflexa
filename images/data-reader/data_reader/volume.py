"""The numbers of the voxels of a volume (NIfTI, and a DICOM series) inside of a shape or of a mask: how large the part is, and how bright.

A volume tells the place of its voxels in mm of the patient, to the right, to the front, and to the head (RAS). A mask is a second volume,
and it can have other voxels: each voxel of the volume then belongs to the voxel of the mask that has its middle. The size of a part comes
from the voxels of the mask itself.
"""

import json
from collections.abc import Iterator, Sequence
from dataclasses import dataclass
from itertools import permutations
from typing import Any, NamedTuple, Protocol

import numpy as np
from scipy import ndimage

from data_reader.errors import ReadError
from data_reader.hdf5 import Array
from data_reader.limits import MASK_BYTES, PIECED_VOXELS, PIECES, SEARCHED_VOXELS, SLICES_AT_ONCE, SORTED_BYTES, VOLUME_LABELS
from data_reader.report import Report
from data_reader.request import InVolume, Plane, Point, Read, Shape
from data_reader.shape import inside

PLANE_AXES: dict[Plane, int] = {"sagittal": 0, "coronal": 1, "axial": 2}
# A step of a volume is on the axis of the mask when its other parts are below this share of a voxel, over the whole volume.
_STRAIGHT = 1e-3
# The voxels of one step of a count, which takes 8 bytes for each.
_COUNTED = 4 << 20


class Volume(Protocol):
    format: str
    # The voxels to the next column, to the next row, and to the next slice.
    size: tuple[int, int, int]
    # The matrix from a voxel to its place in the patient.
    affine: Array
    unit: str | None
    # The values that draw as black and as white, when the file names them.
    window: tuple[float, float] | None
    # Whether the file says that a text is in its pixels, which can be the name of the patient.
    has_text: bool
    # The name of the coordinates, which only DICOM has.
    frame: str | None

    def slices(self, first: int, end: int) -> Iterator[tuple[int, Array]]:
        """The slices from `first` up to and without `end` in pieces, each one with its first slice. The axes are slice, row, and column."""


class Layer(NamedTuple):
    """Some labels of a mask that share no voxel, in the box that holds them. 0 is no label."""

    values: Array
    # The column, the row, and the slice of the first voxel of the box.
    first: tuple[int, int, int]


@dataclass
class Mask:
    layers: list[Layer]
    affine: Array
    names: dict[int, str]


def answer(volume: Volume, mask: Mask | None, read: Read, report: Report) -> bytes:
    report.format = volume.format
    if read.kind == "facts":
        return json.dumps(_facts(volume)).encode()
    about = read.about
    if not isinstance(about, InVolume):
        raise ReadError("not_found", "name")
    parts = mask or (_drawn(volume, about, about.corners) if about.corners else Mask([], volume.affine, {}))
    return json.dumps({**_facts(volume), **_measured(volume, parts, about)}).encode()


def _facts(volume: Volume) -> dict[str, Any]:
    return {"viewer": "volume", "size": volume.size, "voxel": voxel(volume.affine), "unit": volume.unit}


def voxel(affine: Array) -> list[float]:
    return [float(step) for step in np.linalg.norm(affine[:3, :3], axis=0)]


def _drawn(volume: Volume, about: InVolume, outline: Sequence[Point]) -> Mask:
    """The voxels whose middle is in a shape. A page draws it on the slices of one plane, thus its corners lie on one slice."""
    to_voxels = inverse(volume.affine)
    through = axes(volume.affine)[PLANE_AXES[about.plane]]
    across = [axis for axis in range(3) if axis != through]

    def spot(point: Point) -> Array:
        found: Array = to_voxels[:3] @ np.array([*point, 1.0])
        return found

    corners = np.array([spot(corner) for corner in outline])
    ends = {int(at) for at in np.round(corners[:, through])}
    if len(ends) != 1:
        raise ReadError("bad_request", "form")
    ends.add(round(float(spot(about.through)[through])) if about.through else min(ends))
    first, last = np.zeros(3, "i8"), np.array(volume.size) - 1
    first[across] = np.maximum(np.floor(corners[:, across].min(axis=0)), 0)
    last[across] = np.minimum(np.ceil(corners[:, across].max(axis=0)), last[across])
    first[through], last[through] = max(min(ends), 0), min(max(ends), last[through])
    sides = last - first + 1
    if (sides <= 0).any():
        return Mask([], volume.affine, {})
    if sides.prod() > MASK_BYTES:
        raise ReadError("too-large", "address_space", needed=int(sides.prod()))
    one, other = (np.arange(first[axis], last[axis] + 1, dtype="f8") for axis in across)
    x, y = np.meshgrid(one, other, indexing="ij")
    shape = tuple((float(left), float(low)) for left, low in corners[:, across])
    held = inside(Shape(shape, is_box=False), x.ravel(), y.ravel()).reshape(x.shape)
    box = np.repeat(np.expand_dims(held, through), sides[through], axis=through).astype("u2")
    return Mask([Layer(box.transpose(2, 1, 0), (int(first[0]), int(first[1]), int(first[2])))], volume.affine, {})


def axes(affine: Array) -> tuple[int, int, int]:
    """The axis of the voxels that is nearest to each axis of the patient. A volume at an angle has three different ones too."""
    ways = np.abs(affine[:3, :3] / np.linalg.norm(affine[:3, :3], axis=0))
    return max(permutations(range(3), 3), key=lambda order: ways[0, order[0]] + ways[1, order[1]] + ways[2, order[2]])


def inverse(affine: Array) -> Array:
    if not np.isfinite(affine).all() or abs(np.linalg.det(affine[:3, :3])) < 1e-12:
        raise ReadError("unsupported", "layout")
    return np.asarray(np.linalg.inv(affine))


def _measured(volume: Volume, mask: Mask, about: InVolume) -> dict[str, Any]:
    parts = [part for layer in mask.layers for part in _parts(layer)]
    found, pieces = len(parts), _add_pieces(parts, about.by == "piece")
    if about.by == "piece":
        found = sum(part.pieces or 0 for part in parts)
        parts = sorted(pieces, key=lambda part: -part.voxels)[:PIECES]
    if len(parts) > VOLUME_LABELS:
        raise ReadError("too-large", "answer_size")
    _add_voxels(volume, mask.affine, parts)
    return {
        "maskVoxel": voxel(mask.affine),
        "isSameGrid": _share_voxels(volume.affine, mask.affine),
        "found": found,
        "parts": [part.told(mask) for part in sorted(parts, key=lambda part: -part.voxels)],
    }


def _share_voxels(one: Array, other: Array) -> bool:
    """Whether the voxels of two grids lie on each other. A mask can hold only a part of the slices."""
    change = inverse(other) @ one
    change[:3, 3] -= np.round(change[:3, 3])
    return bool(np.allclose(change, np.eye(4), atol=1e-3))


def _parts(layer: Layer) -> list["_Part"]:
    """The labels of a layer, each one with its count of voxels and its box. A mask can hold a whole body, thus one slice at a time."""
    slices, rows, columns = layer.values.shape
    labels = int(layer.values.max(initial=0)) + 1
    counts = np.zeros(labels, "i8")
    held = [np.zeros((labels, side), "?") for side in (columns, rows, slices)]
    for number, one in enumerate(layer.values):
        places = np.flatnonzero(one)
        mine = one.ravel()[places]
        counts += np.bincount(mine, minlength=labels)
        held[0][mine, places % columns] = True
        held[1][mine, places // columns] = True
        held[2][mine, number] = True
    return [
        _Part(layer, int(label), int(counts[label]), [_ends(first, one[label]) for first, one in zip(layer.first, held, strict=True)])
        for label in np.flatnonzero(counts)
    ]


def _ends(first: int, held: Array) -> tuple[int, int]:
    places = np.flatnonzero(held)
    return first + int(places[0]), first + int(places[-1])


class _Part:
    """One label of the mask, or one separate piece of it."""

    def __init__(self, layer: Layer, number: int, voxels: int, ends: list[tuple[int, int]]) -> None:
        # Its number in its layer is its label too, but not for a piece.
        self.layer, self.number, self.label = layer, number, number
        self.voxels, self.ends = voxels, ends
        self.pieces: int | None = None
        self.count = self.lost = 0
        self.sum = self.squares = 0.0
        self.low, self.high = np.inf, -np.inf
        self.values: list[Array] | None = []

    @property
    def box(self) -> int:
        """The voxels of the box around the part."""
        return int(np.prod([high - low + 1 for low, high in self.ends]))

    def add(self, values: Array) -> None:
        good = values[np.isfinite(values)]
        self.lost += len(values) - len(good)
        if not len(good):
            return
        self.count += len(good)
        self.sum += float(good.sum(dtype="f8"))
        self.squares += float(np.square(good, dtype="f8").sum())
        self.low, self.high = min(self.low, float(good.min())), max(self.high, float(good.max()))
        if self.values is not None:
            self.values.append(good)

    @property
    def held(self) -> int:
        """The bytes in memory for the middle value."""
        return 0 if self.values is None else sum(one.nbytes for one in self.values)

    def told(self, mask: Mask) -> dict[str, Any]:
        steps = voxel(mask.affine)
        values, self.values = self.values, None
        middle = [(low + high) / 2 for low, high in self.ends]
        mean = self.sum / self.count if self.count else None
        return {
            "label": self.label,
            "name": mask.names.get(self.label),
            "voxels": self.voxels,
            "volume": self.voxels * abs(float(np.linalg.det(mask.affine[:3, :3]))),
            "box": [(self.ends[axis][1] - self.ends[axis][0] + 1) * steps[axis] for axis in axes(mask.affine)],
            "middle": [float(one) for one in (mask.affine @ np.array([*middle, 1.0]))[:3]],
            "pieces": self.pieces,
            "measured": self.count,
            "noNumber": self.lost,
            "mean": mean,
            "deviation": None if mean is None else float(np.sqrt(max(0.0, self.squares / self.count - mean**2))),
            "min": self.low if self.count else None,
            "median": float(np.median(np.concatenate(values), overwrite_input=True)) if values else None,
            "max": self.high if self.count else None,
        }


def _add_voxels(volume: Volume, affine: Array, parts: Sequence[_Part]) -> None:
    """Give each voxel of the volume to the part that has its middle."""
    if not parts:
        return
    # From a voxel of the volume to the voxel of the mask.
    change = inverse(affine) @ volume.affine
    of_layer: dict[int, list[_Part]] = {}
    for part in parts:
        of_layer.setdefault(id(part.layer), []).append(part)
    layers = [(mine[0].layer, mine) for mine in of_layer.values()]
    first, end = _reach(volume, affine, [layer for layer, _ in layers])
    if (end <= first).any():
        return
    columns, rows = np.arange(first[0], end[0]), np.arange(first[1], end[1])
    for start, piece in volume.slices(int(first[2]), int(end[2])):
        values = piece[:, first[1] : end[1], first[0] : end[0]]
        for layer, mine in layers:
            labels = _labels_at(layer, change, columns, rows, np.arange(start, start + len(piece)))
            if not (held := labels != 0).any():
                continue
            of, found = labels[held], values[held]
            order = np.argsort(of, kind="stable")
            of, found = of[order], found[order]
            for part in mine:
                low, high = np.searchsorted(of, [part.number, part.number + 1])
                if high > low:
                    part.add(found[low:high])
        while sum(part.held for part in parts) > SORTED_BYTES:
            max(parts, key=lambda part: part.held).values = None


def _reach(volume: Volume, affine: Array, layers: Sequence[Layer]) -> tuple[Array, Array]:
    """The box of the volume that can touch the mask."""
    change = inverse(volume.affine) @ affine
    corners = [
        [layer.first[axis] - 0.5 + side * layer.values.shape[2 - axis] for axis, side in enumerate((x, y, z))] + [1.0]
        for layer in layers
        for x in (0, 1)
        for y in (0, 1)
        for z in (0, 1)
    ]
    found = (change @ np.array(corners).T)[:3]
    size = np.array(volume.size)
    # The clip comes first, because a mask far away has numbers that no integer holds.
    first = np.clip(np.floor(found.min(axis=1)), 0, size).astype("i8")
    end = np.clip(np.ceil(found.max(axis=1)) + 1, 0, size).astype("i8")
    return first, end


def _labels_at(layer: Layer, change: Array, columns: Array, rows: Array, slices: Array) -> Array:
    """The label of each voxel of a box of the volume."""
    grid, sides = (columns, rows, slices), layer.values.shape[::-1]
    ways = np.argmax(np.abs(change[:3, :3]), axis=1)
    longest = max(len(columns), len(rows), len(slices), int(columns[-1]) + 1, int(rows[-1]) + 1, int(slices[-1]) + 1)
    others = np.abs(change[:3, :3]).copy()
    others[np.arange(3), ways] = 0
    if len(set(ways.tolist())) == 3 and others.sum() * longest < _STRAIGHT:
        # The axes of the mask are the ones of the volume, thus each axis has its own places.
        places, held = [], []
        for axis in range(3):
            at = _nearest(change[axis, ways[axis]] * grid[ways[axis]] + change[axis, 3]) - layer.first[axis]
            held.append((at >= 0) & (at < sides[axis]))
            places.append(np.clip(at, 0, sides[axis] - 1))
        taken = layer.values[np.ix_(places[2], places[1], places[0])]
        taken = np.where(held[2][:, None, None] & held[1][None, :, None] & held[0][None, None, :], taken, 0)
        # The axes of the result are the ones of the mask. The volume wants its own slice, row, and column.
        order = [2 - int(np.flatnonzero(ways == axis)[0]) for axis in (2, 1, 0)]
        turned: Array = taken.transpose(order)
        return turned
    z, y, x = np.meshgrid(slices, rows, columns, indexing="ij", sparse=True)
    spots = [
        _nearest(change[axis, 0] * x + change[axis, 1] * y + change[axis, 2] * z + change[axis, 3]) - layer.first[axis] for axis in range(3)
    ]
    within = np.logical_and.reduce([(one >= 0) & (one < side) for one, side in zip(spots, sides, strict=True)])
    labels = np.zeros(within.shape, layer.values.dtype)
    labels[within] = layer.values[spots[2][within], spots[1][within], spots[0][within]]
    return labels


def _nearest(places: Array) -> Array:
    # Two grids that share their edges can put a middle on an edge, and rounding errors must not then choose the side.
    return np.floor(np.clip(places, -1e9, 1e9) + 0.5 + 1e-6).astype("i8")


def _add_pieces(parts: Sequence[_Part], is_asked: bool) -> list[_Part]:
    """Count the separate pieces of each part, and give the largest ones when somebody asks for them. The count goes through the box of a
    part, thus the small boxes come first, and the large ones can stay without a count."""
    pieces: list[_Part] = []
    searched = 0
    for part in sorted(parts, key=lambda part: part.box):
        searched += part.box
        if part.box > PIECED_VOXELS or searched > SEARCHED_VOXELS:
            if is_asked:
                raise ReadError("too-large", "address_space", needed=5 * part.box)
            break
        layer, part.pieces = _largest(part)
        if is_asked:
            for piece in _parts(layer):
                piece.label = part.label
                pieces.append(piece)
    return pieces


def _largest(part: _Part) -> tuple[Layer, int]:
    """The largest separate pieces of a part, as numbers from 1, and the count of all. Voxels that share a side, an edge, or a corner are
    one piece."""
    box = tuple(slice(low - first, high - first + 1) for (low, high), first in zip(part.ends, part.layer.first, strict=True))
    numbers, count = ndimage.label(part.layer.values[box[::-1]] == part.number, np.ones((3, 3, 3)))
    sizes = np.zeros(count + 1, "i8")
    for one in np.array_split(numbers.reshape(-1), numbers.size // _COUNTED + 1):
        sizes += np.bincount(one, minlength=count + 1)
    sizes[0] = 0
    largest = np.argsort(-sizes, kind="stable")[: min(PIECES, count)]
    rank = np.zeros(count + 1, "u1")
    rank[largest] = np.arange(1, len(largest) + 1)
    first = part.ends
    return Layer(np.stack([rank[one] for one in numbers]), (first[0][0], first[1][0], first[2][0])), count


def mask_of(volume: Volume, asked: Sequence[int]) -> Mask:
    """A volume whose voxels are labels, with only the asked ones, or each one for none. A volume of shares, for example the output of a
    model, is no mask."""
    kept: list[tuple[int, Array]] = []
    taken = 0
    for start, piece in volume.slices(0, volume.size[2]):
        if not ((piece >= 0) & (piece <= 65_535) & (np.trunc(piece) == piece)).all():
            raise ReadError("unsupported", "layout")
        piece = only(piece.astype("u2"), asked)
        for at in np.flatnonzero(piece.any(axis=(1, 2))):
            kept.append((start + int(at), piece[at].astype(np.min_scalar_type(int(piece[at].max())))))
            if (taken := taken + kept[-1][1].nbytes) > MASK_BYTES:
                raise ReadError("too-large", "address_space", needed=taken)
    return Mask([cropped(kept)] if kept else [], volume.affine, {})


def only(labels: Array, asked: Sequence[int]) -> Array:
    """The labels of 16 bits with 0 for each one that nobody asked for."""
    if not asked:
        return labels
    wanted = np.zeros(1 << 16, "?")
    wanted[list(asked)] = True
    return np.where(wanted[labels], labels, 0)


def cropped(slices: Sequence[tuple[int, Array]]) -> Layer:
    """The smallest box with each label of some slices. A slice that is not there has none."""
    numbers = [at for at, _ in slices]
    rows = np.flatnonzero(np.logical_or.reduce([one.any(axis=1) for _, one in slices]))
    columns = np.flatnonzero(np.logical_or.reduce([one.any(axis=0) for _, one in slices]))
    first, end = min(numbers), max(numbers) + 1
    sides = (end - first, int(rows[-1] - rows[0]) + 1, int(columns[-1] - columns[0]) + 1)
    kind = np.result_type(*{one.dtype for _, one in slices})
    if (needed := kind.itemsize * int(np.prod(sides, dtype="i8"))) > MASK_BYTES:
        raise ReadError("too-large", "address_space", needed=needed)
    box = np.zeros(sides, kind)
    for at, one in slices:
        box[at - first] = one[rows[0] : rows[-1] + 1, columns[0] : columns[-1] + 1]
    return Layer(box, (int(columns[0]), int(rows[0]), first))


def in_pieces(first: int, end: int) -> Iterator[tuple[int, int]]:
    for start in range(first, end, SLICES_AT_ONCE):
        yield start, min(start + SLICES_AT_ONCE, end)
