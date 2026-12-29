"""The two pictures that an agent sees: the shown channels of an image in one picture, and one slice of a volume. Each one is a PNG of a
bounded size, thus no tile and no voxel leaves the reader for it."""

import io
import math
from collections.abc import Callable, Sequence
from typing import Any

import numpy as np
from PIL import Image as Picture

from data_reader.errors import ReadError
from data_reader.hdf5 import Array
from data_reader.limits import BAND_BYTES, PICTURE_HEIGHT, PICTURE_WIDTH, PLANE_BYTES, SLICES_AT_ONCE
from data_reader.report import Report
from data_reader.request import InPicture, InSlice, Light
from data_reader.shape import Box
from data_reader.volume import PLANE_AXES, Volume, axes, inverse, voxel
from data_reader.wire import binary

# The parts of the values that draw as black and in the full color when nobody gives a range, as in the app.
_DARK, _BRIGHT = 0.01, 0.998
# The window of soft tissue in Hounsfield units, with which the app opens a CT.
_SOFT_TISSUE = (-160.0, 240.0)
# The copies of the drawn slice, and of one step of the volume, that are in memory at the same time, in numbers of 8 bytes. A step is there
# as the bytes of the storage, as the bytes of one read, and as numbers.
_COPIES, _STEP_COPIES = 4, 3


def picture(
    levels: Sequence[tuple[int, int]], pixel_bytes: int, about: InPicture, is_rgb: bool, pixels: Callable[[int, int, Box], Array]
) -> bytes:
    """`pixels` gives a box of a channel at a level, or the colors of the box for an image of colors."""
    full_width, full_height = levels[0]
    (left, right), (top, bottom) = about.box or ((0, full_width), (0, full_height))
    box = Box(max(0, math.floor(left)), max(0, math.floor(top)), min(full_width, math.ceil(right)), min(full_height, math.ceil(bottom)))
    if box.end_x <= box.x or box.end_y <= box.y:
        raise ReadError("bad_request", "form")
    width, height = box.end_x - box.x, box.end_y - box.y
    scale = min(PICTURE_WIDTH / width, PICTURE_HEIGHT / height)
    # A small part shows each pixel as a square, thus a model sees the pixels that are there.
    size = (width * int(scale), height * int(scale)) if scale >= 1 else (max(1, round(width * scale)), max(1, round(height * scale)))
    step = width / size[0]

    def part_at(level: int) -> tuple[Box, tuple[float, float, float, float]]:
        """The pixels of a level that the box touches, and the place of the box in them."""
        level_width, level_height = levels[level]
        across, down = level_width / full_width, level_height / full_height
        part = Box(
            math.floor(box.x * across),
            math.floor(box.y * down),
            min(level_width, math.ceil(box.end_x * across)),
            min(level_height, math.ceil(box.end_y * down)),
        )
        end_x, end_y = min(box.end_x * across, part.end_x) - part.x, min(box.end_y * down, part.end_y) - part.y
        return part, (box.x * across - part.x, box.y * down - part.y, end_x, end_y)

    last = len(levels) - 1
    level = max((at for at, one in enumerate(levels) if full_width / one[0] <= step), default=0)
    while level < last and part_at(level)[0].area * pixel_bytes > BAND_BYTES:
        level += 1
    part, inside = part_at(level)

    def shrunk(values: Array) -> Array:
        return np.asarray(Picture.fromarray(values).resize(size, Picture.Resampling.BOX, box=inside))

    told = {"width": size[0], "height": size[1], "box": {"x": [box.x, box.end_x], "y": [box.y, box.end_y]}, "pixel": step}
    if not about.lights:
        return binary({**told, "ranges": []}, {"png": _png(shrunk(np.ascontiguousarray(pixels(level, 0, part)[..., :3])))})
    whole = Box(0, 0, *levels[last])
    ranges = _ranges(about.lights, is_rgb, lambda channel: pixels(last, channel, whole))
    parts = []
    for light, (low, high) in zip(about.lights, ranges, strict=True):
        values = np.nan_to_num(pixels(level, light.channel, part).astype("f4"), nan=low, posinf=high, neginf=low)
        parts.append(np.clip((shrunk(values) - low) / (high - low), 0, 1))
    return binary({**told, "ranges": ranges}, {"png": _png(_mixed(about.lights, parts))})


def _ranges(lights: Sequence[Light], is_rgb: bool, smallest: Callable[[int], Array]) -> list[tuple[float, float]]:
    """The range of each channel. The ones that nobody gave come from the smallest level. Red, green, and blue share one, because a range
    for each of them alone changes the balance of the colors."""
    if is_rgb and not any(light.range for light in lights):
        ends = [_ends(smallest(light.channel))[1] for light in lights]
        return [(0.0, max(ends) if max(ends) > 0 else 1.0)] * len(lights)
    return [light.range or _ends(smallest(light.channel)) for light in lights]


def _ends(values: Array) -> tuple[float, float]:
    """The range of some values. A few bright or dark ones do not set it."""
    held = np.sort(values[np.isfinite(values)], axis=None)
    if not len(held):
        return 0.0, 1.0
    low, high = (float(held[min(int(part * len(held)), len(held) - 1)]) for part in (_DARK, _BRIGHT))
    return low, high if high > low else low + 1


def _mixed(lights: Sequence[Light], parts: Sequence[Array]) -> Array:
    """The light of the channels on black. The markers add up. A stain of the nuclei gives way to them by the part of the brightest one,
    thus a marker inside a nucleus keeps its color."""
    markers = [part for light, part in zip(lights, parts, strict=True) if not light.is_ground]
    brightest = np.max(markers, axis=0) if markers else 0
    mixed = np.zeros((*parts[0].shape, 3), "f4")
    for light, part in zip(lights, parts, strict=True):
        mixed += (part * (1 - brightest) if light.is_ground else part)[..., None] * np.array(light.color, "f4")
    return np.rint(np.clip(mixed, 0, 255)).astype("u1")


def slice_of(volume: Volume, about: InSlice, report: Report) -> bytes:
    """One slice as a radiologist sees it: the right of the patient is at the left of the picture. A volume at an angle draws along its own
    axes."""
    report.format = volume.format
    # A slice goes to an agent.
    if volume.has_text:
        raise ReadError("unsupported", "layout")
    affine, order = volume.affine, axes(volume.affine)
    toward = PLANE_AXES[about.plane]
    through = order[toward]
    across, up = (axis for axis in range(3) if axis != toward)
    count = volume.size[through]

    def rises(axis: int) -> bool:
        return bool(affine[axis, order[axis]] > 0)

    index, shown = _index(volume, about, through, rises(toward))
    drawn_pixels, (columns, rows, slices) = math.prod(volume.size) // count, volume.size
    step = columns * rows * (1 if through == 2 else min(slices, SLICES_AT_ONCE))
    if (needed := 8 * (drawn_pixels * _COPIES + step * _STEP_COPIES)) > PLANE_BYTES:
        raise ReadError("too-large", "address_space", needed=needed)
    if through == 2:
        [(_, piece)] = volume.slices(index, index + 1)
        values = piece[0]
    else:
        lines = []
        for _, piece in volume.slices(0, volume.size[2]):
            lines.append(piece.take(index, axis=2 - through))
            # The next step comes before the loop gives the name to it.
            del piece
        values = np.concatenate(lines)
    # The rows of `values` are the higher one of the two axes that are left.
    if order[up] < order[across]:
        values = values.T
    if rises(up):
        values = values[::-1]
    # From the left of the picture to the right, a sagittal slice goes to the front, and each other one goes to the left of the patient.
    if rises(across) != (about.plane == "sagittal"):
        values = values[:, ::-1]
    low, high = about.window or volume.window or (_SOFT_TISSUE if volume.unit == "HU" else _ends(values))
    gray = np.rint(np.clip((np.nan_to_num(values.astype("f8"), nan=low) - low) / (high - low), 0, 1) * 255).astype("u1")
    steps = voxel(affine)
    wide, tall = values.shape[1] * steps[order[across]], values.shape[0] * steps[order[up]]
    scale = min(PICTURE_WIDTH / wide, PICTURE_HEIGHT / tall)
    size = max(1, round(wide * scale)), max(1, round(tall * scale))
    middle = [(side - 1) / 2 for side in volume.size]
    middle[through] = index
    header: dict[str, Any] = {
        "width": size[0],
        "height": size[1],
        "slice": shown,
        "slices": count,
        "place": [float(one) for one in (affine @ np.array([*middle, 1.0]))[:3]],
        "window": [low, high],
        "unit": volume.unit,
    }
    drawn = Picture.fromarray(np.ascontiguousarray(gray)).resize(size, Picture.Resampling.BILINEAR)
    return binary(header, {"png": _png(np.asarray(drawn))})


def _index(volume: Volume, about: InSlice, through: int, is_rising: bool) -> tuple[int, int]:
    """The slice along the axis of the volume, and its number as the app counts: from the left, the back, or the feet of the patient."""
    count = volume.size[through]
    if isinstance(about.at, tuple):
        spot = np.round(inverse(volume.affine)[:3] @ np.array([*about.at, 1.0]))
        if (spot < 0).any() or (spot >= volume.size).any():
            raise ReadError("bad_request", "form")
        index = int(spot[through])
        return index, index if is_rising else count - 1 - index
    shown = count // 2 if about.at is None else about.at
    if shown >= count:
        raise ReadError("bad_request", "form")
    return shown if is_rising else count - 1 - shown, shown


def _png(pixels: Array) -> Array:
    out = io.BytesIO()
    Picture.fromarray(pixels).save(out, "PNG")
    return np.frombuffer(out.getvalue(), "u1")


def warm() -> None:
    """The library loads its writer of a PNG at the first one, and a locked process cannot open it."""
    _png(np.zeros((1, 1, 3), "u1"))
