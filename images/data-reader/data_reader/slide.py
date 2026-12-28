"""A slide of a 3DHISTECH scanner (MIRAX): an `.mrxs` file with a small preview, and beside it a folder with the same name.

The folder has the settings (`Slidedat.ini`), the place of each stored picture (`Index.dat`), and the pictures (`Data0000.dat` and more).
OpenReadout reads this format only from a disk. Thus this module reads it, by the public notes of OpenSlide and of OpenReadout. The scanner
takes photos that overlap, and it stores each photo as a square of small pictures. A second table has the place of each photo.
"""

import codecs
import io
import struct
import zlib
from collections.abc import Sequence
from typing import Any, NamedTuple

import numpy as np
from PIL import BmpImagePlugin, JpegImagePlugin, PngImagePlugin  # noqa: F401 # Pillow loads them at the first picture, after the lock.
from PIL import Image as Picture

from data_reader.errors import ReadError
from data_reader.hdf5 import Array
from data_reader.limits import DIRECTORY_BYTES, MIB, RANGE_BYTES, STRIP_BYTES
from data_reader.remote import Range, Remote

MRXS = "mrxs"

_SETTINGS_BYTES = 4 * MIB
_ZOOM, _FILTERS = "Slide zoom level", "Slide filter level"
_PLACES = ("VIMSLIDE_POSITION_BUFFER", "default")
_PACKED_PLACES = ("StitchingIntensityLayer", "StitchingIntensityLevel")
# A flag, and the x and the y of a photo in pixels of the full image.
_PHOTO = np.dtype([("flag", "u1"), ("x", "<i4"), ("y", "<i4")])
# The version of the index, before the name of the slide.
_VERSION_BYTES = 5
# A picture of a level: its cell in the grid, its place, its size, and its file. Another item has two unknown numbers in place of the cell.
_PICTURE_NUMBERS, _ITEM_NUMBERS = 4, 5
_MOST_LEVELS, _MOST_ZOOM = 32, 30
_FORMATS = ("JPEG", "PNG", "BMP")
# The names in the settings.
_NAMES = (*_FORMATS, "JPG", "BMP24")
_MODES = ("L", "P", "RGB", "RGBA")
_WHITE = 0xFFFFFF
# Python loads a codec at its first use, and the locked process cannot.
for _name in ("utf-16", "utf-8-sig"):
    codecs.lookup(_name)


class _Pieces(NamedTuple):
    """The parts of the stored pictures of a level, and where each one goes. All sizes are in pixels of the level."""

    picture: Array  # its row in the pictures of the level
    x: Array
    y: Array
    # The part of the picture. Its size is the same for all pieces of a level.
    from_x: Array
    from_y: Array
    width: float
    height: float


class _Level(NamedTuple):
    # The cells of the grid that a picture covers, on each side.
    step: int
    width: int
    height: int
    # The width and the height of each stored picture.
    picture: tuple[int, int]
    fill: Array
    pictures: Array


class Slide:
    """The slide as OpenReadout gives a file, thus the viewer reads both in one way. It has one image."""

    format = MRXS

    def __init__(self, remote: Remote, files: Sequence[tuple[str, Range]]) -> None:
        """`files` has the path and the place of each file. The first one is the `.mrxs` file."""
        folder = files[0][0].rpartition(".")[0].casefold() + "/"
        self._remote = remote
        remote.files = [start for _, (start, _) in files]
        members = [(path.casefold().removeprefix(folder), place) for path, place in files if path.casefold().startswith(folder)]
        self._members = dict(members)
        # Windows wrote the names, where small and large letters are equal.
        if len(self._members) < len(members):
            raise ReadError("unsupported", "layout")
        self._settings = _parsed(self._member("Slidedat.ini", _SETTINGS_BYTES))
        general = self._settings["GENERAL"]
        self._index = self._member(self._settings["HIERARCHICAL"].get("INDEXFILE", "Index.dat"), DIRECTORY_BYTES)
        name = general["SLIDE_ID"].encode()
        self._roots = _VERSION_BYTES + len(name)
        if self._index[_VERSION_BYTES : self._roots] != name:
            raise ReadError("unsupported", "layout")
        self._columns, self._rows = int(general["IMAGENUMBER_X"]), int(general["IMAGENUMBER_Y"])
        # The pictures on each side of a photo.
        self._side = int(general.get("CameraImageDivisionsPerSide", 1))
        if min(self._columns, self._rows, self._side) <= 0 or self._columns % self._side or self._rows % self._side:
            raise ReadError("unsupported", "layout")
        self._photos = self._read_photos()
        zoom = self._records("HIER", _ZOOM)
        if not 1 <= len(zoom) <= _MOST_LEVELS:
            raise ReadError("unsupported", "layout")
        self._levels: list[_Level] = []
        for record, _, section in zoom:
            self._levels.append(self._level(record, self._settings[section]))
        self._pieces: dict[int, _Pieces] = {}
        # The place of each asked channel in the colors of a stored picture, or None for a slide with colors.
        self._parts: list[int] | None = None
        about: dict[str, Any] = {"name": general.get("SLIDE_NAME"), "channels": [{}], "samples_per_pixel": 3}
        if "FLUORESCENCE" in general.get("SLIDE_TYPE", "").upper():
            filters = [self._settings[section] for _, _, section in self._records("HIER", _FILTERS)]
            # The scanner stores blue first.
            self._parts = [2 - int(one["STORING_CHANNEL_NUMBER"]) for one in filters]
            if not self._parts or len(set(self._parts)) < len(self._parts) or not set(self._parts) <= {0, 1, 2}:
                raise ReadError("unsupported", "colors")
            names = [one.get("FILTER_NAME") or f"Channel {at + 1}" for at, one in enumerate(filters)]
            about |= {"samples_per_pixel": len(names), "sample_names": names}
        first = self._settings[zoom[0][2]]
        size = {axis: _decimal(first.get(f"MICROMETER_PER_PIXEL_{axis.upper()}", "0")) for axis in "xy"}
        about |= {"size_x": self._levels[0].width, "size_c": 1, "size_z": 1, "size_t": 1, "physical_size": {**size, "unit": "µm"}}
        self.images = [about]

    def dtype(self, _: int) -> np.dtype[Any]:
        return np.dtype("u1")

    def levels(self, _: int) -> list[dict[str, int]]:
        return [{"size_x": level.width, "size_y": level.height} for level in self._levels]

    def read_plane(self, *, level: int, region: tuple[int, int, int, int], **_: int) -> Array:
        """The pixels of a region of a level. In a small level, the place of a photo is between two pixels, and a pixel then has the value
        of the nearest stored one. Where two photos overlap, the later one shows. A place without a photo has the color of the file."""
        x, y, width, height = region
        out = np.empty((height, width, 3), "u1")
        out[:] = self._levels[level].fill
        pieces = self._pieces_of(level)
        is_inside = (pieces.x < x + width) & (pieces.x + pieces.width > x) & (pieces.y < y + height) & (pieces.y + pieces.height > y)
        found = np.flatnonzero(is_inside)
        found = found[np.argsort(pieces.picture[found], kind="stable")]
        pictures, starts = np.unique(pieces.picture[found], return_index=True)
        places = [self._place(*row) for row in self._levels[level].pictures[pictures, 1:].tolist()]
        self._remote.plan(places)
        for place, own in zip(places, np.split(found, starts)[1:], strict=True):
            pixels = _decoded(self._bytes(place), self._levels[level].picture)
            for at in own:
                rows, from_rows = _nearest(pieces.y[at], pieces.from_y[at], pieces.height, y, height)
                columns, from_columns = _nearest(pieces.x[at], pieces.from_x[at], pieces.width, x, width)
                out[rows, columns] = pixels[from_rows[:, None], from_columns]
        return out if self._parts is None else out[..., self._parts]

    def _member(self, name: str, most: int) -> bytes:
        """A whole file of the folder."""
        first, end = self._members.get(name.casefold(), (0, 0))
        if end - first > most:
            raise ReadError("too-large", "address_space", needed=end - first)
        if first == end:
            raise ReadError("unsupported", "layout")
        self._remote.plan([(first, end)])
        return self._bytes((first, end))

    def _bytes(self, place: Range) -> bytes:
        self._remote.seek(place[0])
        return self._remote.read(place[1] - place[0])

    def _place(self, start: int, size: int, file: int) -> Range:
        """The place of an item of the index."""
        first, end = self._members.get(self._settings["DATAFILE"].get(f"FILE_{file}", "").casefold(), (0, 0))
        if not 0 < size <= min(RANGE_BYTES, end - first - start):
            raise ReadError("unsupported", "outside_file")
        return first + start, first + start + size

    def _records(self, kind: str, wanted: str) -> list[tuple[int, str, str]]:
        """The number, the name, and the section of each record of a layer. The index counts the records of all layers of a kind."""
        layers, number = self._settings["HIERARCHICAL"], 0
        for at in range(int(layers[f"{kind}_COUNT"])):
            count = int(layers[f"{kind}_{at}_COUNT"])
            if layers.get(f"{kind}_{at}_NAME") == wanted:
                names = (f"{kind}_{at}_VAL_{value}" for value in range(count))
                # A name that is not there ends this, thus a count without end takes no memory.
                return [(number + value, layers[name], layers.get(f"{name}_SECTION", "")) for value, name in enumerate(names)]
            number += count
        return []

    def _items(self, root: int, record: int, numbers: int) -> Array:
        """The items of a record, one row for each. They are in a chain of pages, and the first page has none."""
        [table] = struct.unpack_from("<I", self._index, self._roots + 4 * root)
        [page] = struct.unpack_from("<I", self._index, table + 4 * record)
        found, left = [np.empty(0, "<u4")], len(self._index)
        while page:
            count, following = struct.unpack_from("<II", self._index, page)
            if count:
                found.append(np.frombuffer(self._index, "<u4", count * numbers, page + 8))
            # Pages that share no byte fit into the file. Thus a chain that comes back to a page ends here.
            left -= 8 + 4 * count * numbers
            if left < 0:
                raise ReadError("unsupported", "layout")
            page = following
        return np.concatenate(found).reshape(-1, numbers)

    def _read_photos(self) -> Array | None:
        """The place of each photo, row by row, or None for a slide whose pictures lie side by side."""
        for (layer, wanted), is_packed in ((_PLACES, False), (_PACKED_PLACES, True)):
            for record, name, _ in self._records("NONHIER", layer):
                if name != wanted or not len(items := self._items(1, record, _ITEM_NUMBERS)):
                    continue
                size = self._columns // self._side * (self._rows // self._side) * _PHOTO.itemsize
                if size > DIRECTORY_BYTES:
                    raise ReadError("too-large", "address_space", needed=size)
                place = self._place(*items[0, 2:].tolist())
                self._remote.plan([place])
                data = self._bytes(place)
                unpacked = zlib.decompressobj()
                if is_packed:
                    data = unpacked.decompress(data, size + 1)
                if len(data) != size or (is_packed and (not unpacked.eof or unpacked.unused_data)):
                    raise ReadError("unsupported", "layout")
                return np.frombuffer(data, _PHOTO)
        # The settings name a table that is not there. Its pictures do not lie side by side.
        if {_PLACES[0], _PACKED_PLACES[0]} & set(self._settings["HIERARCHICAL"].values()):
            raise ReadError("unsupported", "layout")
        return None

    def _level(self, record: int, about: dict[str, str]) -> _Level:
        before = self._levels[-1].step if self._levels else 1
        zoom = int(about.get("IMAGE_CONCAT_FACTOR", 1 if self._levels else 0))
        if not 0 <= zoom <= _MOST_ZOOM or (step := before << zoom) > 1 << _MOST_ZOOM or (step == before and self._levels):
            raise ReadError("unsupported", "layout")
        if about.get("IMAGE_FORMAT", "JPEG").upper() not in _NAMES:
            raise ReadError("unsupported", "compression")
        width, height = int(about["DIGITIZER_WIDTH"]), int(about["DIGITIZER_HEIGHT"])
        if min(width, height) <= 0:
            raise ReadError("unsupported", "layout")
        if (needed := 3 * width * height) > STRIP_BYTES:
            raise ReadError("too-large", "address_space", needed=needed)
        pictures = self._items(0, record, _PICTURE_NUMBERS)
        if not self._levels and not len(pictures):
            raise ReadError("unsupported", "layout")
        cell_x, cell_y = pictures[:, 0] % self._columns, pictures[:, 0] // self._columns
        if (cell_y >= self._rows).any() or (cell_x % step).any() or (cell_y % step).any():
            raise ReadError("unsupported", "layout")
        # The last one of two pictures with one cell.
        _, last = np.unique(pictures[::-1, 0], return_index=True)
        color = int(about.get("IMAGE_FILL_COLOR_BGR", _WHITE))
        fill = np.array([color >> shift & 0xFF for shift in (0, 8, 16)], "u1")
        if self._levels:
            full = self._levels[0]
            size = [max(1, side * full.step // step) for side in (full.width, full.height)]
        else:
            size = [
                self._full_size(cells, picture, step, _decimal(about.get(f"OVERLAP_{axis}", "0")))
                for cells, picture, axis in ((self._columns, width, "X"), (self._rows, height, "Y"))
            ]
        return _Level(step, size[0], size[1], (width, height), fill, pictures[len(pictures) - 1 - last])

    def _full_size(self, cells: int, picture: int, step: int, overlap: float) -> int:
        """The size that OpenSlide gives, thus a place in an annotation is the same in both."""
        if self._photos is None:
            return -(-cells // step) * picture
        photo, shared = picture * self._side / step, np.floor(overlap + 0.5) / step
        return max(1, int(cells // self._side * (photo - shared) + shared))

    def _pieces_of(self, at: int) -> _Pieces:
        if at not in self._pieces:
            self._pieces[at] = self._placed(self._levels[at])
        return self._pieces[at]

    def _placed(self, level: _Level) -> _Pieces:
        """The pieces of a level. A piece is a whole picture, or the part of one photo in a picture that holds many of them.

        A picture that is lost would show as background, thus a level that does not cover each picture of the full image is refused.
        """
        step, side, (width, height) = level.step, self._side, level.picture
        full_y, full_x = np.divmod(self._levels[0].pictures[:, 0].astype("i8"), self._columns)
        if not np.isin(full_y // step * step * self._columns + full_x // step * step, level.pictures[:, 0]).all():
            raise ReadError("unsupported", "layout")
        cell_y, cell_x = np.divmod(level.pictures[:, 0].astype("i8"), self._columns)
        zeros = np.zeros(len(cell_x))
        if self._photos is None:
            return _Pieces(np.arange(len(cell_x)), cell_x // step * width, cell_y // step * height, zeros, zeros, width, height)
        if max(step, side) % min(step, side):
            raise ReadError("unsupported", "layout")
        shows, scale = self._shown(self._photos), step / self._levels[0].step
        if step <= side:
            photo = cell_y // side * (self._columns // side) + cell_x // side
            x = self._photos["x"][photo] / scale + cell_x % side // step * width
            y = self._photos["y"][photo] / scale + cell_y % side // step * height
            held = np.flatnonzero(shows[photo])
            return _Pieces(held, x[held], y[held], zeros[held], zeros[held], width, height)
        cells = self._cells(step)
        # Each photo that shows has its picture, because the level covers the full image.
        picture = np.searchsorted(level.pictures[:, 0], cells)
        photo = np.flatnonzero(shows)
        row, column = np.divmod(photo, self._columns // side)
        return _Pieces(
            picture[photo],
            self._photos["x"][photo] / scale,
            self._photos["y"][photo] / scale,
            column * side % step / step * width,
            row * side % step / step * height,
            width * side / step,
            height * side / step,
        )

    def _shown(self, photos: Array) -> Array:
        """The photos that show: the full image has a picture of each one, and its flag is set. An old scanner sets no flag at all."""
        first = self._levels[0]
        if first.step <= self._side:
            cell_y, cell_x = np.divmod(first.pictures[:, 0].astype("i8"), self._columns)
            shows = np.zeros(len(photos), bool)
            shows[cell_y // self._side * (self._columns // self._side) + cell_x // self._side] = True
        else:
            shows = np.isin(self._cells(first.step), first.pictures[:, 0])
        is_set = photos["flag"] == 1
        return shows & is_set if is_set.any() else shows

    def _cells(self, step: int) -> Array:
        """For each photo, the cell of the picture that holds it, when a picture is larger than a photo."""
        column, row = (np.arange(cells // self._side) * self._side // step * step for cells in (self._columns, self._rows))
        cells: Array = (row[:, None] * self._columns + column).ravel()
        return cells


def _nearest(place: float, start: float, size: float, first: int, count: int) -> tuple[slice, Array]:
    """Along one side of a region: the pixels that a piece covers, and the stored pixel for each of them."""
    covered = np.arange(max(first, int(np.floor(place))), min(first + count, int(np.ceil(place + size))))
    # Not `rint`: it rounds 0.5 to 0 and 1.5 to 2, thus it takes each second pixel two times when a place ends with 0.5.
    nearest = np.clip(np.floor(start + covered - place + 0.5), np.floor(start), np.ceil(start + size) - 1)
    return slice(covered[0] - first, covered[-1] + 1 - first), nearest.astype(int)


def _decoded(data: bytes, size: tuple[int, int]) -> Array:
    with Picture.open(io.BytesIO(data), formats=_FORMATS) as picture:
        # Both come from the head of the picture, before Pillow takes the memory for its pixels.
        if picture.size != size or picture.mode not in _MODES:
            raise ReadError("unsupported", "layout")
        return np.asarray(picture.convert("RGB"))


def _parsed(data: bytes) -> dict[str, dict[str, str]]:
    """The sections of the settings, each with its values."""
    text = data.decode("utf-16" if data.startswith(codecs.BOM_UTF16_LE) else "utf-8-sig", "replace")
    sections: dict[str, dict[str, str]] = {}
    section: dict[str, str] = {}
    for line in text.splitlines():
        if line.startswith("[") and line.rstrip().endswith("]"):
            section = sections.setdefault(line.strip()[1:-1], {})
        elif "=" in line:
            name, _, value = line.partition("=")
            section.setdefault(name.strip(), value.strip())
    return sections


def _decimal(text: str) -> float:
    # The scanner writes the numbers in the form of its country.
    return float(text.replace(",", "."))
