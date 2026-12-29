"""The separate objects of one channel of an image, for example nuclei. The method is fixed and has no learned weights. The caller gives the
range of the widths, and the pixels come at a scale where the typical width is some tens of pixels.

1. The ground of each place is what stays when each bright thing up to the largest width goes away.
2. Each pixel above the ground climbs to a peak of the brightness together with the distance to the edge. Two hills with a high pass between
   them are one object, when both together are not too large.
3. An object must stand out of the ring around it, against the noise of its place, and on each side.

Each step looks only at the surroundings, thus two parts of an image see the same object in the same way, and a dark place changes nothing
for a bright one. The numbers below come from images with nuclei that people outlined. A change of one of them needs a new measurement and
a new `METHOD`.
"""

from typing import NamedTuple

import numpy as np
from scipy import ndimage

from data_reader.hdf5 import Array

METHOD = "local-contrast-1"
# How far a step looks, in times of the largest width.
REACH = 4

_LOCAL_TOP, _LOCAL_MEAN = 0.25, 0.2
_OWN_TOP = 0.45
_BRIGHTNESS, _DISTANCE = 0.6, 0.7
# Two hills are one object when the lower peak is less than this above the pass, and both together have at most this share of the largest
# area.
_PASS, _TOGETHER = 0.05, 0.7
# In noise alone, the largest contrast was 3.8 times the noise. In images with nuclei, 95 of 100 were above 15 times.
_CONTRAST = 4.0
_OF_LOCAL_TOP = 0.1
_WEAKEST_SIDE = 0.3
# Whole numbers hide a noise below this.
_ROUNDING = 0.3
# Numbers with a fraction hide a noise below this share of the brightest pixel around.
_FLOAT_ROUNDING = 1e-6

_AHEAD = ((0, 1), (1, 0), (1, 1), (1, -1))
_AROUND = (*_AHEAD, (0, -1), (-1, 0), (-1, -1), (-1, 1))


class Objects(NamedTuple):
    # The number of the object of each pixel, from 1, and 0 for no object.
    inside: Array
    # The number of the object whose ring has the pixel. No ring has a pixel of an object.
    around: Array
    size: int
    # The objects with a width outside of the range. They have no number.
    smaller: Array
    larger: Array


def objects(pixels: Array, narrowest: float, widest: float, dark: bool = False) -> Objects:
    """The objects with a width from `narrowest` to `widest`, in pixels. The width is the one of a circle with the same area."""
    is_whole = pixels.dtype.kind in "iu"
    pixels = pixels.astype("f4")
    pixels[~np.isfinite(pixels)] = 0
    if dark:
        pixels = -pixels
    typical = (narrowest + widest) / 2
    smooth = ndimage.gaussian_filter(pixels, typical / 24)
    signal = smooth - _opened(smooth, _odd(2 * widest))
    top = ndimage.gaussian_filter(ndimage.maximum_filter(signal, _odd(1.5 * widest)), widest / 2)
    around = _odd(2 * widest)
    noise = np.maximum(_noise(pixels, around), _ROUNDING if is_whole else _FLOAT_ROUNDING * ndimage.maximum_filter(np.abs(pixels), around))
    wide = _odd(3 * typical)
    mean = ndimage.uniform_filter(smooth, wide)
    spread = np.sqrt(np.maximum(ndimage.uniform_filter(smooth * smooth, wide) - mean**2, 0))
    mask = _filled((signal > _LOCAL_TOP * top) & (signal > 0) & (smooth > mean - _LOCAL_MEAN * spread), np.pi / 4 * narrowest**2)
    if not mask.any():
        none = np.zeros(pixels.shape, "i4")
        return Objects(none, none, 0, np.zeros((0, 2)), np.zeros((0, 2)))
    del mean, spread
    even = ndimage.gaussian_filter(signal, typical / 10)
    distance = np.minimum(ndimage.distance_transform_edt(mask).astype("f4") * 2 / typical, _DISTANCE)
    height = ndimage.gaussian_filter(distance, typical / 10)
    height += _BRIGHTNESS * even / (ndimage.maximum_filter(even, _odd(2 * typical)) + 1e-6)
    hills, count = _hills(height, mask, _TOGETHER * np.pi / 4 * widest**2)
    tops = np.concatenate([[0], ndimage.maximum(even, hills, np.arange(1, count + 1))])
    hills[signal <= _OWN_TOP * tops[hills]] = 0
    return _good_parts(signal, noise, top, hills, narrowest, widest)


def means(values: Array, numbers: Array, count: int) -> Array:
    """The mean of the finite values of each object, from the first one, and NaN for an object with none."""
    values, numbers = values.ravel(), numbers.ravel()
    known = np.isfinite(values)
    sums = np.bincount(numbers[known], values[known], count + 1)
    with np.errstate(invalid="ignore"):
        found: Array = (sums / np.bincount(numbers[known], minlength=count + 1))[1:]
    return found


def middles(numbers: Array, count: int) -> Array:
    """The middle of each object as x and y. The middle of the first pixel is at a half."""
    places = np.flatnonzero(numbers)
    of = numbers.ravel()[places]
    sizes = np.maximum(np.bincount(of, minlength=count + 1), 1)
    y, x = (np.bincount(of, at, count + 1) / sizes for at in np.unravel_index(places, numbers.shape))
    return np.column_stack([x, y])[1:] + 0.5


def _odd(width: float) -> int:
    return int(width) | 1


def _opened(values: Array, side: int) -> Array:
    opened: Array = ndimage.maximum_filter(ndimage.minimum_filter(values, side), side)
    return opened


def _filled(mask: Array, largest: float) -> Array:
    """The mask with its small holes. A gap between the objects of a crowd is larger, and it stays."""
    holes, count = ndimage.label(~mask)
    is_small = np.bincount(holes.ravel(), minlength=count + 1) <= largest
    filled: Array = mask | is_small[holes]
    return filled


def _noise(pixels: Array, side: int) -> Array:
    """The noise of a pixel at each place. The filter gives 0 for each even slope of the light."""
    rough = np.abs(ndimage.convolve(pixels, np.outer([1, -2, 1], [1, -2, 1]).astype("f4")))
    noise: Array = ndimage.uniform_filter(rough, side) * (np.sqrt(np.pi / 2) / 6)
    return noise


def _hills(height: Array, mask: Array, largest: float) -> tuple[Array, int]:
    """The hill of each pixel of the mask, from 1. Each pixel climbs to its highest neighbor until it is at a peak."""
    rows, columns = (at + 1 for at in np.nonzero(mask))
    place = np.full([side + 2 for side in mask.shape], -1, "i4")
    place[rows, columns] = np.arange(len(rows))
    heights = np.full(place.shape, -np.inf, "f4")
    heights[rows, columns] = mine = height[mask]
    best, to = mine.copy(), np.arange(len(rows), dtype="i4")
    for down, right in _AROUND:
        other, at = heights[rows + down, columns + right], place[rows + down, columns + right]
        # An equal neighbor with a larger number is higher, thus a flat top has one peak and no circle.
        higher = (other > best) | ((other == best) & (at > to))
        best, to = np.where(higher, other, best), np.where(higher, at, to)
    while not np.array_equal(further := to[to], to):
        to = further
    peaks, hill = np.unique(to, return_inverse=True)
    owners = _joined(mine[peaks], np.bincount(hill), largest, *_passes(hill, mine, place, rows, columns, len(peaks)))
    names, number = np.unique(owners, return_inverse=True)
    hills = np.zeros(mask.shape, "i4")
    hills[mask] = number[hill] + 1
    return hills, len(names)


def _passes(hill: Array, mine: Array, place: Array, rows: Array, columns: Array, count: int) -> tuple[Array, Array]:
    """The highest pass between each two hills that touch, the highest pass first. A pair is `low * count + high`."""
    pairs, passes = [], []
    for down, right in _AHEAD:
        at = place[rows + down, columns + right]
        here = np.flatnonzero(at >= 0)
        one, other = hill[here], hill[at[here]]
        apart = one != other
        pairs.append((np.minimum(one, other) * count + np.maximum(one, other))[apart])
        passes.append(np.minimum(mine[here], mine[at[here]])[apart])
    pair, height = np.concatenate(pairs), np.concatenate(passes)
    order = np.argsort(-height, kind="stable")
    pair, height = pair[order], height[order]
    _, first = np.unique(pair, return_index=True)
    first.sort()
    return pair[first], height[first]


def _joined(tops: Array, sizes: Array, largest: float, pairs: Array, passes: Array) -> Array:
    """The peak that each hill belongs to, after each low pass joined its two hills."""
    owner, size = list(range(len(tops))), sizes.tolist()

    def of(hill: int) -> int:
        while owner[hill] != hill:
            owner[hill] = owner[owner[hill]]
            hill = owner[hill]
        return hill

    for pair, height in zip(pairs.tolist(), passes.tolist(), strict=True):
        higher, lower = (of(hill) for hill in divmod(pair, len(tops)))
        if tops[higher] < tops[lower]:
            higher, lower = lower, higher
        if higher != lower and tops[lower] - height < _PASS and size[lower] + size[higher] <= largest:
            owner[lower] = higher
            size[higher] += size[lower]
    return np.array([of(hill) for hill in range(len(tops))])


def _good_parts(signal: Array, noise: Array, top: Array, hills: Array, narrowest: float, widest: float) -> Objects:
    """The largest part of each hill, when it stands out and its width is in the range."""
    parts, found = _connected(hills)
    sizes = np.bincount(parts.ravel(), minlength=found + 1)
    sizes[0] = 0
    owner = np.zeros(found + 1, "i8")
    owner[parts.ravel()] = hills.ravel()
    # The last part of each hill is its largest one. Of two equal parts, the one with the higher number is the last.
    by_hill = np.lexsort((np.arange(found + 1), sizes, owner))
    is_largest = np.zeros(found + 1, dtype=bool)
    is_largest[by_hill[np.flatnonzero(np.diff(owner[by_hill], append=-1))]] = True
    is_largest[0] = False
    ring = ndimage.maximum_filter(np.where(is_largest[parts], parts, 0), _odd((narrowest + widest) / 4))
    ring[parts > 0] = 0
    places = middles(parts, found)
    contrast, weakest = _contrasts(signal, parts, ring, found)
    good = is_largest[1:] & (contrast > _CONTRAST * means(noise, parts, found)) & (contrast > _OF_LOCAL_TOP * means(top, parts, found))
    good &= weakest > _WEAKEST_SIDE * contrast
    widths = 2 * np.sqrt(sizes[1:] / np.pi)
    fits = good & (widths >= narrowest) & (widths <= widest)
    numbers = np.concatenate([[0], np.cumsum(fits) * fits]).astype("i4")
    smaller, larger = places[good & (widths < narrowest)], places[good & (widths > widest)]
    return Objects(numbers[parts], numbers[ring], int(fits.sum()), smaller, larger)


def _contrasts(signal: Array, parts: Array, ring: Array, count: int) -> tuple[Array, Array]:
    """How far each object is above its ring, and above the brightest of the four sides of the ring. Uneven light has a brighter
    side."""
    on = np.flatnonzero(ring)
    of, values = ring.ravel()[on], signal.ravel()[on]
    # How far a pixel is from the middle, times the size of the object. These are whole numbers, thus a pixel on a diagonal has the same
    # side wherever the part of the image starts.
    inside = np.flatnonzero(parts)
    owner = parts.ravel()[inside]
    sizes = np.bincount(owner, minlength=count + 1)
    down, right = (
        at * sizes[of] - np.bincount(owner, own, count + 1)[of]
        for at, own in zip(np.unravel_index(on, ring.shape), np.unravel_index(inside, parts.shape), strict=True)
    )
    side = np.where(np.abs(right) > np.abs(down), np.where(right > 0, 0, 1), np.where(down > 0, 2, 3))
    pixels = np.bincount(of * 4 + side, minlength=4 * count + 4).reshape(-1, 4)[1:]
    sums = np.bincount(of * 4 + side, values, 4 * count + 4).reshape(-1, 4)[1:]
    own = means(signal, parts, count)
    # An object in a crowd can have no ring. The signal is above the ground already, thus its ring is then 0.
    contrast = own - sums.sum(axis=1) / np.maximum(pixels.sum(axis=1), 1)
    brightest = np.where(pixels > 0, sums / np.maximum(pixels, 1), -np.inf).max(axis=1)
    return contrast, np.where(np.isfinite(brightest), own - brightest, contrast)


def _connected(hills: Array) -> tuple[Array, int]:
    """The connected parts of each hill. Two hills that touch are two parts."""
    cut = np.zeros(hills.shape, dtype=bool)
    for one, other in ((np.s_[:, 1:], np.s_[:, :-1]), (np.s_[1:], np.s_[:-1])):
        cut[one] |= (hills[one] != hills[other]) & (hills[one] > 0) & (hills[other] > 0)
    parts, count = ndimage.label((hills > 0) & ~cut)
    # A pixel of the cut goes to a part of its own hill.
    left, right, above, below = np.s_[:, :-1], np.s_[:, 1:], np.s_[:-1], np.s_[1:]
    for here, there in ((left, right), (above, below), (right, left), (below, above)):
        take = cut[here] & (parts[here] == 0) & (parts[there] > 0) & (hills[here] == hills[there])
        parts[here][take] = parts[there][take]
    return parts, int(count)
