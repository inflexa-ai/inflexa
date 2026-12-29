"""One volume of a NIfTI file (version 1 or 2, in one file, plain or in gzip)."""

import struct
from collections.abc import Iterator
from typing import Any

import numpy as np

from data_reader.errors import ReadError
from data_reader.gzipped import GZIP, unpacked
from data_reader.hdf5 import Array
from data_reader.limits import UNPACKED_BYTES
from data_reader.remote import Range, Remote
from data_reader.volume import in_pieces

_MAGIC = {b"n+1\0": (344, 348), b"n+2\0": (4, 540)}
_KINDS = {2: "u1", 4: "i2", 8: "i4", 16: "f4", 64: "f8", 256: "i1", 512: "u2", 768: "u4", 1024: "i8", 1280: "u8"}
# The mm of a unit of length. A tool that names none writes mm.
_MILLIMETERS = {0: 1.0, 1: 1000.0, 2: 1.0, 3: 0.001}
_HEAD_BYTES = 540
_MOST_BEFORE = 1 << 24


def is_nifti(remote: Remote, file: Range) -> bool:
    head = _start(remote, file, 352)
    return any(head[at : at + 4] == magic for magic, (at, _) in _MAGIC.items())


def _start(remote: Remote, file: Range, count: int) -> bytes:
    """The first bytes, unpacked."""
    remote.seek(file[0])
    held = remote.read(min(count, file[1] - file[0]))
    if not held.startswith(GZIP):
        return held
    held = b""
    for piece in unpacked(remote, file):
        held += piece[:count]
        if len(held) >= count:
            break
    return held[:count]


class Nifti:
    format = "nifti"
    unit: str | None = None
    frame: str | None = None

    def __init__(self, remote: Remote, file: Range) -> None:
        self._remote, self._file = remote, file
        remote.seek(file[0])
        self._is_packed = remote.read(len(GZIP)) == GZIP
        head = _start(remote, file, _HEAD_BYTES)
        is_second = head[4:8] == b"n+2\0"
        order = "<" if head[:4] == struct.pack("<i", 540 if is_second else 348) else ">"

        def told(form: str, at: int) -> tuple[Any, ...]:
            return struct.unpack_from(order + form, head, at)

        if is_second:
            [kind, bits], sides, steps = told("2h", 12), told("8q", 16), told("8d", 104)
            [offset], [slope, more], [units] = told("q", 168), told("2d", 176), told("i", 500)
            [by_turn, by_rows], turn, rows = told("2i", 344), told("6d", 352), told("12d", 400)
        else:
            sides, [kind, bits], steps = told("8h", 40), told("2h", 70), told("8f", 76)
            [offset], [slope, more], [units] = told("f", 108), told("2f", 112), told("B", 123)
            [by_turn, by_rows], turn, rows = told("2h", 252), told("6f", 256), told("12f", 280)
        rank = sides[0]
        if kind not in _KINDS or not 1 <= rank <= 7 or not offset == int(offset) or not 348 <= offset <= _MOST_BEFORE:
            raise ReadError("unsupported", "layout")
        self._kind = np.dtype(order + _KINDS[kind])
        sides = (*sides[1 : rank + 1], *(7 - rank) * [1])
        # The reader must not choose between the times of a series of volumes.
        if self._kind.itemsize * 8 != bits or min(sides) < 1 or max(sides[3:]) > 1 or units & 7 not in _MILLIMETERS:
            raise ReadError("unsupported", "layout")
        self.size = (int(sides[0]), int(sides[1]), int(sides[2]))
        self._offset, self._slice = int(offset), self.size[0] * self.size[1] * self._kind.itemsize
        needed = self._offset + self._slice * self.size[2]
        if needed > UNPACKED_BYTES:
            raise ReadError("too-large", "address_space", needed=needed)
        if not self._is_packed and needed > file[1] - file[0]:
            raise ReadError("unsupported", "layout")
        self._slope: float
        self._more: float
        self._slope, self._more = (slope, more if np.isfinite(more) else 0) if np.isfinite(slope) and slope else (1, 0)
        bright, dark = told("2d", 192) if is_second else told("2f", 124)
        self.has_text = False
        self.window = (dark, bright) if np.isfinite([dark, bright]).all() and dark < bright else None
        self.affine = _affine(by_turn, by_rows, turn, rows, steps)
        self.affine[:3] *= _MILLIMETERS[units & 7]

    def slices(self, first: int, end: int) -> Iterator[tuple[int, Array]]:
        if self._is_packed:
            yield from self._unpacked_slices(first, end)
            return
        for start, stop in in_pieces(first, end):
            place = self._file[0] + self._offset
            self._remote.plan([(place + start * self._slice, place + stop * self._slice)])
            self._remote.seek(place + start * self._slice)
            yield start, self._values(self._remote.read((stop - start) * self._slice))

    def _unpacked_slices(self, first: int, end: int) -> Iterator[tuple[int, Array]]:
        """gzip has no places, thus the slices before the first one go by too."""
        pieces, held, skip = unpacked(self._remote, self._file), bytearray(), self._offset + first * self._slice
        for start, stop in in_pieces(first, end):
            needed = (stop - start) * self._slice
            while len(held) < needed:
                piece = next(pieces, None)
                if piece is None:
                    raise ReadError("unsupported", "layout")
                held += piece[skip:]
                skip = max(0, skip - len(piece))
            yield start, self._values(bytes(held[:needed]))
            del held[:needed]
        # Only the end of a gzip tells if its bytes are right.
        for _ in pieces:
            pass

    def _values(self, data: bytes) -> Array:
        if len(data) % self._slice:
            raise ReadError("unsupported", "layout")
        values: Array = np.frombuffer(data, self._kind).reshape(-1, self.size[1], self.size[0])
        return values if (self._slope, self._more) == (1, 0) else values.astype("f8") * self._slope + self._more


def _affine(by_turn: int, by_rows: int, turn: tuple[float, ...], rows: tuple[float, ...], steps: tuple[float, ...]) -> Array:
    """The place of the voxels, with the choice of the viewer: the form with the higher code, and the rows when both are equal."""
    if by_turn <= 0 and by_rows <= 0:
        raise ReadError("unsupported", "layout")
    from_rows, from_turn = np.eye(4), np.eye(4)
    from_rows[:3] = np.array(rows).reshape(3, 4)
    b, c, d, *place = turn
    a = float(np.sqrt(max(0.0, 1 - b * b - c * c - d * d)))
    ways = np.array(
        [
            [a * a + b * b - c * c - d * d, 2 * (b * c - a * d), 2 * (b * d + a * c)],
            [2 * (b * c + a * d), a * a + c * c - b * b - d * d, 2 * (c * d - a * b)],
            [2 * (b * d - a * c), 2 * (c * d + a * b), a * a + d * d - b * b - c * c],
        ]
    )
    from_turn[:3, :3] = ways * np.abs(steps[1:4]) * [1, 1, -1 if steps[0] < 0 else 1]
    from_turn[:3, 3] = place
    if by_turn > 0 and by_rows > 0 and np.linalg.det(from_rows[:3, :3]) * np.linalg.det(from_turn[:3, :3]) < 0:
        # The two forms tell opposite sides of the body.
        raise ReadError("unsupported", "layout")
    affine = from_turn if by_turn > by_rows else from_rows
    if not np.isfinite(affine).all() or abs(np.linalg.det(affine[:3, :3])) < 1e-12:
        raise ReadError("unsupported", "layout")
    return affine
