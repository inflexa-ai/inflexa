"""The places of an image and of a map: a rectangle of pixels, and what is inside of a shape that a person drew."""

from typing import NamedTuple

import numpy as np

from data_reader.hdf5 import Array
from data_reader.request import Shape


class Box(NamedTuple):
    x: int
    y: int
    end_x: int
    end_y: int

    @property
    def area(self) -> int:
        return (self.end_x - self.x) * (self.end_y - self.y)


def inside(shape: Shape, x: Array, y: Array) -> Array:
    """Whether each point is in the shape."""
    if shape.is_box:
        (left, low), (right, high) = shape.corners
        within: Array = (x >= left) & (x <= right) & (y >= low) & (y <= high)
        return within
    # A ray from the point crosses the line an odd number of times. The form is the one of `lassoTest` in the contracts of the harness.
    passes = np.zeros(len(x), dtype=bool)
    x1, y1 = shape.corners[-1]
    for x2, y2 in shape.corners:
        if y1 != y2:
            passes ^= ((y1 > y) != (y2 > y)) & (x < (x2 - x1) * ((y - y1) / (y2 - y1)) + x1)
        x1, y1 = x2, y2
    return passes
