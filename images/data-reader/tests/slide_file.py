"""Small slides of 3DHISTECH with known pixels: an `.mrxs` file, and a folder with its settings, its index, and its pictures."""

import io
import struct
import zlib
from collections.abc import Callable, Sequence
from dataclasses import dataclass, field

import numpy as np
from PIL import Image as Picture

from tests.image_file import Array, File

# The size of a stored picture, and the count of them on each side of a photo.
WIDTH, HEIGHT, SIDE = 64, 48, 4
PHOTO = (HEIGHT * SIDE, WIDTH * SIDE, 3)
OVERLAP = 16
NAME = "0123456789ABCDEF0123456789ABCDEF"
_PAGE = 5

Item = tuple[int, int, int, int]


@dataclass
class Slide:
    """`photos` has the pixels and the place of each photo by its column and its row. A photo that is not there was not taken."""

    photos: dict[tuple[int, int], tuple[Array, tuple[int, int]]]
    levels: int = 5
    form: str = "PNG"
    table: str = "plain"
    # The name of each filter, and the color that holds it, where 0 is blue. A slide without filters has colors.
    filters: Sequence[tuple[str, int]] = ()
    fill: int = 0x0A141E
    # Unused bytes after each picture.
    space: int = 0
    # Each second picture is in the second data file. Else the full image is in the first file, and the smaller levels are in the second.
    takes_turns: bool = False
    # Changes to the settings, and to the items of a level.
    settings: dict[str, str] = field(default_factory=dict)
    items: Callable[[int, list[Item]], list[Item]] = lambda _, items: items

    @property
    def grid(self) -> tuple[int, int]:
        columns, rows = zip(*self.photos, strict=True)
        return max(columns) + 1, max(rows) + 1

    @property
    def background(self) -> Array:
        return np.array([self.fill & 255, self.fill >> 8 & 255, self.fill >> 16], "u1")

    @property
    def full(self) -> Array:
        """The full image: each stored picture at its place. Where two overlap, the later one in the grid is on top."""
        (columns, rows), (height, width, _) = self.grid, PHOTO
        if self.table == "none":
            return self._side_by_side(1)
        out = np.empty((rows * (height - OVERLAP) + OVERLAP, columns * (width - OVERLAP) + OVERLAP, 3), "u1")
        out[:] = self.background
        for cell_y, cell_x in np.ndindex(rows * SIDE, columns * SIDE):
            if one := self.photos.get((cell_x // SIDE, cell_y // SIDE)):
                y, x = cell_y % SIDE * HEIGHT, cell_x % SIDE * WIDTH
                part = one[0][y : y + HEIGHT, x : x + WIDTH]
                to = out[one[1][1] + y :, one[1][0] + x :][:HEIGHT, :WIDTH]
                to[:] = part[: to.shape[0], : to.shape[1]]
        return out

    def _side_by_side(self, step: int) -> Array:
        columns, rows = (-(-SIDE * count // step) * step for count in self.grid)
        out = np.empty((rows * HEIGHT, columns * WIDTH, 3), "u1")
        out[:] = self.background
        for (column, row), (pixels, _) in self.photos.items():
            out[row * PHOTO[0] : (row + 1) * PHOTO[0], column * PHOTO[1] : (column + 1) * PHOTO[1]] = pixels
        return out[::step, ::step]

    def _pictures(self, step: int) -> list[tuple[int, bytes]]:
        """The cell and the bytes of each stored picture of a level."""
        found, pixels = [], self._side_by_side(step)
        taken = {(column * SIDE // step, row * SIDE // step) for column, row in self.photos}
        for y in range(pixels.shape[0] // HEIGHT):
            for x in range(pixels.shape[1] // WIDTH):
                if (step > SIDE and (x, y) not in taken) or (step <= SIDE and (x * step // SIDE, y * step // SIDE) not in self.photos):
                    continue
                out = io.BytesIO()
                one = pixels[y * HEIGHT : (y + 1) * HEIGHT, x * WIDTH : (x + 1) * WIDTH]
                Picture.fromarray(one).save(out, self.form, **({"quality": 95, "subsampling": 0} if self.form == "JPEG" else {}))
                found.append((y * step * SIDE * self.grid[0] + x * step, out.getvalue()))
        return found

    def files(self) -> dict[str, bytes]:
        """The bytes of each file of the folder."""
        data = [bytearray(f"01.01{NAME}00{number}".encode() + bytes(256)) for number in range(2)]

        def add(number: int, more: bytes) -> tuple[int, int, int]:
            data[number] += more + bytes(self.space)
            return len(data[number]) - self.space - len(more), len(more), number

        def stored(level: int) -> list[Item]:
            found = self._pictures(1 << level)
            return self.items(
                level, [(cell, *add(at % 2 if self.takes_turns else min(level, 1), one)) for at, (cell, one) in enumerate(found)]
            )

        levels = [stored(level) for level in range(self.levels)]
        (columns, rows), table = self.grid, b""
        for row in range(rows):
            for column in range(columns):
                photo = self.photos.get((column, row))
                table += struct.pack("<Bii", photo is not None, *(photo[1] if photo else (-7, 1 << 30)))
        layer, record = {"packed": ("StitchingIntensityLayer", "StitchingIntensityLevel")}.get(
            self.table, ("VIMSLIDE_POSITION_BUFFER", "default")
        )
        others = [] if self.table == "none" else [[(0, 0, *add(0, zlib.compress(table) if self.table == "packed" else table))]]
        kinds = "FLUORESCENCE" if self.filters else "BRIGHTFIELD"
        lines = [
            "[GENERAL]",
            f"SLIDE_ID = {NAME}",
            "SLIDE_NAME = A slide",
            f"IMAGENUMBER_X = {SIDE * columns}",
            f"IMAGENUMBER_Y = {SIDE * rows}",
            f"CameraImageDivisionsPerSide = {SIDE}",
            f"SLIDE_TYPE = SLIDE_TYPE_{kinds}",
            "[HIERARCHICAL]",
            "INDEXFILE = Index.dat",
            "HIER_COUNT = 2",
            "HIER_0_NAME = Slide zoom level",
            f"HIER_0_COUNT = {self.levels}",
            "HIER_1_NAME = Slide filter level",
            f"HIER_1_COUNT = {len(self.filters)}",
            *(f"HIER_0_VAL_{at}_SECTION = LEVEL_{at}" for at in range(self.levels)),
            *(f"HIER_0_VAL_{at} = ZoomLevel_{at}" for at in range(self.levels)),
            *(f"HIER_1_VAL_{at}_SECTION = FILTER_{at}" for at in range(len(self.filters))),
            *(f"HIER_1_VAL_{at} = FilterLevel_{at}" for at in range(len(self.filters))),
            f"NONHIER_COUNT = {len(others) + 1}",
            "NONHIER_0_NAME = Scan data layer",
            "NONHIER_0_COUNT = 1",
            "NONHIER_0_VAL_0 = ScanDataLayer_Empty",
            *([f"NONHIER_1_NAME = {layer}", "NONHIER_1_COUNT = 1", f"NONHIER_1_VAL_0 = {record}"] if others else []),
            "[DATAFILE]",
            "FILE_COUNT = 2",
            "FILE_0 = Data0000.dat",
            "FILE_1 = Data0001.dat",
        ]
        for at in range(self.levels):
            lines += [
                f"[LEVEL_{at}]",
                f"IMAGE_CONCAT_FACTOR = {min(at, 1)}",
                f"IMAGE_FORMAT = {self.form}",
                f"IMAGE_FILL_COLOR_BGR = {self.fill}",
                f"DIGITIZER_WIDTH = {WIDTH}",
                f"DIGITIZER_HEIGHT = {HEIGHT}",
                f"OVERLAP_X = {OVERLAP >> at}",
                f"OVERLAP_Y = {OVERLAP >> at}",
                # Some scanners write the numbers with a comma.
                f"MICROMETER_PER_PIXEL_X = 0,{25 << at}",
                f"MICROMETER_PER_PIXEL_Y = 0.{25 << at}",
            ]
        for at, (name, stored) in enumerate(self.filters):
            lines += [f"[FILTER_{at}]", f"FILTER_NAME = {name}", f"STORING_CHANNEL_NUMBER = {stored}"]
        pairs = [line.partition(" = ") for line in lines]
        text = "\r\n".join(f"{name}{between}{self.settings.get(name, value)}" for name, between, value in pairs)
        return {
            "Slidedat.ini": b"\xef\xbb\xbf" + text.encode(),
            "Index.dat": index([*levels, *([] for _ in self.filters)], [[], *others]),
            "Data0000.dat": bytes(data[0]),
            "Data0001.dat": bytes(data[1]),
        }


def index(*roots: Sequence[Sequence[tuple[int, ...]]]) -> bytes:
    """Two tables, each with a place for each record. A record is a chain of pages, and its first page is empty."""
    out = bytearray(b"01.02" + NAME.encode() + bytes(4 * len(roots)))
    for number, records in enumerate(roots):
        table = len(out)
        struct.pack_into("<I", out, 5 + len(NAME) + 4 * number, table)
        out += bytes(4 * len(records))
        for at, items in enumerate(records):
            # The place of a record with no item is 0.
            link = table + 4 * at
            for page in [[], *(items[start : start + _PAGE] for start in range(0, len(items), _PAGE))] if items else []:
                struct.pack_into("<I", out, link, len(out))
                link = len(out) + 4
                out += struct.pack("<II", len(page), 0) + b"".join(struct.pack(f"<{len(item)}I", *item) for item in page)
    return bytes(out)


class SlideFile(File):
    """A slide on the disk of the host, and its reads through HTTP."""

    def put(self, files: dict[str, bytes], folder: str = "slide") -> None:
        # Pillow does not look at the preview, and neither does the reader.
        self.path = self.path.with_name(f"{folder}.mrxs")
        self.path.write_bytes(b"\xff\xd8\xff\xd9")
        self.members = [f"{folder}/{name}" for name in files]
        for name, data in files.items():
            (self.path.with_name(folder) / name).parent.mkdir(exist_ok=True)
            (self.path.with_name(folder) / name).write_bytes(data)

    @property
    def grant(self) -> str:
        return self.host.grant(self.path.name, *self.members)


def photo(seed: int) -> Array:
    """Noise, thus each pixel shows where it is from. No value is a color of the background."""
    values: Array = np.random.default_rng(seed).integers(100, 256, PHOTO, "u1")
    return values


def scanned(make: Callable[[int], Array] = photo) -> dict[tuple[int, int], tuple[Array, tuple[int, int]]]:
    """Photos in 3 columns and 2 rows, with an overlap that is not equal everywhere. One of them was not taken."""
    places = {(0, 0): (0, 0), (1, 0): (239, 3), (2, 0): (480, 1), (0, 1): (2, 175), (2, 1): (478, 176)}
    return {cell: (make(at), place) for at, (cell, place) in enumerate(places.items())}
