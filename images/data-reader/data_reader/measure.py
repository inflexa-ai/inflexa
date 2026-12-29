"""The numbers of a part of an image: the pixels of each channel in a shape, and the separate objects with each channel in them."""

import json
import math
from collections.abc import Callable, Sequence
from typing import Any, NamedTuple

import numpy as np

from data_reader.errors import ReadError
from data_reader.hdf5 import Array
from data_reader.image_objects import METHOD, REACH, Objects, means, middles, objects
from data_reader.limits import ANSWER_BYTES, BAND_BYTES, MEASURED_PARTS, MEASURED_SIDE, NARROWEST_OBJECT, OBJECT_PIXELS
from data_reader.request import InImage, Read, Shape
from data_reader.shape import Box, inside

# The numbers of a channel have this many digits in the answer.
_DIGITS = 6


class _Grid(NamedTuple):
    """The pixels that the answer counts: the ones of a level, or the means of squares of `shrink` pixels of it."""

    level: int
    shrink: int
    width: int
    height: int
    # The sides of a pixel, in pixels of the full image.
    across: float
    down: float
    # The size of the full image. The last pixel of a row or of a column can reach over its edge, and only its part inside counts.
    full: tuple[int, int]

    def middles_of(self, part: Box) -> tuple[Array, Array]:
        """The middles of the columns and of the rows of a part, in pixels of the full image."""

        def middles(first: int, end: int, step: float, side: int) -> Array:
            edges = np.minimum(np.arange(first, end + 1) * step, side)
            between: Array = (edges[:-1] + edges[1:]) / 2
            return between

        return middles(part.x, part.end_x, self.across, self.full[0]), middles(part.y, part.end_y, self.down, self.full[1])


def measure(
    levels: Sequence[tuple[int, int]], pixel_bytes: int, read: Read, about: InImage, pixels: Callable[[int, int, Box], Array]
) -> bytes:
    """The numbers of one part. `pixels` gives a box of a channel at a level. Each part reads the surroundings that its objects need, and
    it has the objects with their middle in it, thus each object is in one part only."""
    shape, exclude, asked = about.shape, about.exclude, about.objects
    if not _touches(shape, *levels[0]):
        raise ReadError("bad_request", "form")
    grid = _grid(levels, shape, exclude, sum(asked.width) / 2 if asked else None)
    covered = _covered(grid, shape, exclude)
    count = _count(covered)
    if read.part >= count:
        raise ReadError("bad_request", "form")
    part = _part(covered, read.part)
    margin = math.ceil(REACH * asked.width[1] / min(grid.across, grid.down)) if asked else 0
    around = Box(
        max(0, part.x - margin), max(0, part.y - margin), min(grid.width, part.end_x + margin), min(grid.height, part.end_y + margin)
    )
    if (needed := around.area * grid.shrink**2 * pixel_bytes) > BAND_BYTES:
        raise ReadError("too-large", "address_space", needed=needed)

    def values_of(channel: int) -> Array:
        width, height = levels[grid.level]
        box = Box(*(at * grid.shrink for at in around))
        return _shrunk(pixels(grid.level, channel, box._replace(end_x=min(box.end_x, width), end_y=min(box.end_y, height))), grid.shrink)

    def is_mine(places: Array) -> Array:
        """Which places are in the shape and in the part."""
        x, y = places[:, 0] + around.x, places[:, 1] + around.y
        in_part = (x >= part.x) & (x < part.end_x) & (y >= part.y) & (y < part.end_y)
        # An object in the last pixel can have its middle over the edge.
        at_x, at_y = np.minimum(x * grid.across, grid.full[0]), np.minimum(y * grid.down, grid.full[1])
        in_shape: Array = in_part & (inside(shape, at_x, at_y) ^ exclude)
        return in_shape

    known: dict[int, Array] = {}
    found: Objects | None = None
    if asked:
        known[asked.channel] = values_of(asked.channel)
        narrowest, widest = (edge / math.sqrt(grid.across * grid.down) for edge in asked.width)
        found = objects(known[asked.channel], narrowest, widest, asked.dark)
        places = middles(found.inside, found.size)
        mine = is_mine(places)
        numbers = int(mine.sum()) * (3 + 2 * len(read.channels))
        # A number takes at least a digit and a comma.
        if (least := 2 * numbers) > ANSWER_BYTES:
            raise ReadError("too-large", "answer_size", needed=least)
    x, y = np.meshgrid(*grid.middles_of(part))
    here = (inside(shape, x.ravel(), y.ravel()) ^ exclude).reshape(x.shape)
    channels, in_objects, in_rings = [], [], []
    for channel in read.channels:
        values = known[channel] if channel in known else values_of(channel)
        cut = values[part.y - around.y : part.end_y - around.y, part.x - around.x : part.end_x - around.x]
        channels.append(_numbers(cut[here]))
        if found:
            in_objects.append(means(values, found.inside, found.size))
            in_rings.append(means(values, found.around, found.size))
    told: dict[str, Any] = {"parts": count, "pixel": grid.across, "pixels": int(here.sum()), "channels": channels, "objects": None}
    if found:
        areas = np.bincount(found.inside.ravel(), minlength=found.size + 1)[1:] * grid.across * grid.down
        each = np.column_stack([places[:, 0] + around.x, places[:, 1] + around.y, areas, *in_objects, *in_rings])
        each[:, 0] *= grid.across
        each[:, 1] *= grid.down
        told["objects"] = {
            "method": METHOD,
            "smaller": int(is_mine(found.smaller).sum()),
            "larger": int(is_mine(found.larger).sum()),
            "each": [[_told(value) for value in one] for one in each[mine].tolist()],
        }
    return json.dumps(told, separators=(",", ":")).encode()


def _grid(levels: Sequence[tuple[int, int]], shape: Shape, exclude: bool, typical: float | None) -> _Grid:
    """The coarsest pixels that show an object of the typical width well, or the finest ones whose parts are few."""
    (full_width, full_height), last = levels[0], len(levels) - 1

    def grid_of(level: int, shrink: int = 1) -> _Grid:
        width, height = levels[level]
        across, down = full_width / width * shrink, full_height / height * shrink
        return _Grid(level, shrink, -(-width // shrink), -(-height // shrink), across, down, levels[0])

    if typical is None:
        return next((one for at in range(last) if _count(_covered(one := grid_of(at), shape, exclude)) <= MEASURED_PARTS), grid_of(last))
    if typical < NARROWEST_OBJECT:
        raise ReadError("unsupported", "layout")
    level = max((at for at in range(len(levels)) if typical >= OBJECT_PIXELS * grid_of(at).across), default=0)
    # The next level of a file can be 4 or 16 times coarser.
    times = max(1, int(typical / (OBJECT_PIXELS * grid_of(level).across)))
    return grid_of(level, 1 << (times.bit_length() - 1))


def _touches(shape: Shape, width: int, height: int) -> bool:
    """Whether the shape can have a pixel. Without it, the rest of the image is the whole image, and that is no answer."""
    xs, ys = zip(*shape.corners, strict=True)
    return bool(min(xs) < width and max(xs) >= 0 and min(ys) < height and max(ys) >= 0)


def _covered(grid: _Grid, shape: Shape, exclude: bool) -> Box:
    """The pixels around the shape, or the whole image without the shape."""
    if exclude:
        return Box(0, 0, grid.width, grid.height)
    xs, ys = zip(*shape.corners, strict=True)
    return Box(
        max(0, math.floor(min(xs) / grid.across)),
        max(0, math.floor(min(ys) / grid.down)),
        min(grid.width, math.floor(max(xs) / grid.across) + 1),
        min(grid.height, math.floor(max(ys) / grid.down) + 1),
    )


def _columns(covered: Box) -> int:
    return max(0, -((covered.x - covered.end_x) // MEASURED_SIDE))


def _count(covered: Box) -> int:
    """The count of the squares. The file gives the sides of the image, thus nothing makes a list of them."""
    return _columns(covered) * max(0, -((covered.y - covered.end_y) // MEASURED_SIDE))


def _part(covered: Box, at: int) -> Box:
    row, column = divmod(at, _columns(covered))
    x, y = covered.x + column * MEASURED_SIDE, covered.y + row * MEASURED_SIDE
    return Box(x, y, min(x + MEASURED_SIDE, covered.end_x), min(y + MEASURED_SIDE, covered.end_y))


def _shrunk(values: Array, times: int) -> Array:
    """The mean of each square of `times` pixels, in the type of the values."""
    if times == 1:
        return values
    rows, columns = (np.arange(0, side, times) for side in values.shape)
    sums = np.add.reduceat(np.add.reduceat(values.astype("f8"), rows, axis=0), columns, axis=1)
    counts = np.outer(np.diff(rows, append=values.shape[0]), np.diff(columns, append=values.shape[1]))
    small: Array = (np.rint(sums / counts) if values.dtype.kind in "iu" else sums / counts).astype(values.dtype)
    return small


def _numbers(values: Array) -> dict[str, float | None]:
    values = values[np.isfinite(values)]
    if not len(values):
        return {"count": 0, "sum": 0, "min": None, "max": None}
    return {
        "count": len(values),
        "sum": _finite(float(values.sum(dtype="f8"))),
        "min": _finite(float(values.min())),
        "max": _finite(float(values.max())),
    }


def _finite(value: float) -> float | None:
    return value if math.isfinite(value) else None


def _told(value: float) -> float | None:
    return float(f"{value:.{_DIGITS}g}") if math.isfinite(value) else None
