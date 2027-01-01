"""The viewer of images: the facts of a file, and some tiles of a level. OpenReadout decodes the pixels, and it ends the process when the
memory is short. Thus each bound comes before the call."""

import io
import json
import re
from collections import Counter
from collections.abc import Iterable, Iterator, Sequence
from dataclasses import replace
from functools import partial
from typing import IO, Any, NamedTuple, cast

import numpy as np
import openreadout
from PIL import Image as Picture

from data_reader.errors import ReadError
from data_reader.hdf5 import Array
from data_reader.limits import ANSWER_BYTES, BAND_BYTES, GIB, KIB, PLANE_BYTES, STORAGE_WAITS, STRIP_BYTES, TILE, WHOLE_PLANE_BYTES
from data_reader.measure import measure
from data_reader.microscopes import CZI, GEL, LIF, ND2, OneSegment, frames_of, vendor_of
from data_reader.picture import picture
from data_reader.remote import Range, Remote, joined
from data_reader.report import Report
from data_reader.request import InImage, InPicture, Read
from data_reader.shape import Box
from data_reader.slide import MRXS, Slide
from data_reader.tiff import (
    COLORS,
    COMPRESSION,
    HEIGHT,
    PLANAR,
    PURPOSE,
    RESTARTS,
    SAMPLES,
    STRIP_ROWS,
    STRIPS,
    TILE_HEIGHT,
    TILE_WIDTH,
    WIDTH,
    Pages,
    is_tiff,
)
from data_reader.wire import binary

# The kinds of TIFF that have a test, by their name in the library.
_NDPI = "ndpi"
_LSM = "lsm"
_FORMATS = {
    "ome-tiff": "ome-tiff",
    "plain": "tiff",
    "imagej": "imagej",
    "aperio-svs": "svs",
    "hamamatsu-ndpi": _NDPI,
    "zeiss-lsm": _LSM,
    "perkinelmer-qptiff": "qptiff",
    "leica-scn": "leica-scn",
}
# The places in a larger file need 64 bits, and the library reads 32 of them.
_LARGEST_NDPI = 4 * GIB

_NOT_COMPRESSED, _JPEG = 1, 7
# JPEG in its two forms, and the JPEG 2000 of Aperio. The library turns the colors of only these into red, green, and blue.
_WITH_YCBCR = {6, _JPEG, 33003}
_ONE_PLANE_FOR_EACH_SAMPLE = 2
# Gray where 0 is black, red with green and blue, and the colors of JPEG, which the library turns into red, green, and blue.
_GRAY, _RGB, _TABLE, _YCBCR = 1, 2, 3, 6
_RGB_NAMES = ("Red", "Green", "Blue", "Alpha")
_JPEG_QUALITY = 90
# A scanner takes a photo of the label of a slide, and one of the whole slide with its label. These are the names that programs give them.
_PHOTO_NAME = re.compile(r"(?<![a-z])(?:label|barcode|macro|overview|thumbnail|preview)(?![a-z-])", re.IGNORECASE)
# The largest pixel of a scan in micrometers, at a magnification of about 2. A pixel of a photo of a slide is larger.
_SCANNED_PIXEL = 5
# The mark that a scanner puts on the photo of the whole slide.
_PHOTO_PURPOSE = 8
# What the header of an answer takes for a tile and for an array, at most.
_TOLD_BYTES = 100
_SUM_NUMBERS = 1 << 20
# OpenReadout reads through a 64 KiB aligned buffer; align planned ranges so band edges never miss the plan.
_READER_PAGE = 64 * KIB


class Level(NamedTuple):
    width: int
    height: int


class _Look(NamedTuple):
    """What some pages of a TIFF tell."""

    pages: int
    # Whether one of them says that it is a photo of the whole slide.
    is_marked: bool
    is_color: bool
    has_tiles: bool
    has_strips: bool


class Image(NamedTuple):
    at: int
    name: str
    # The levels of the file, and the place of each one in the file. The levels that the reader makes come after them.
    stored: list[Level]
    places: list[int]
    levels: list[Level]
    planes: int
    times: int
    micrometers: float | None
    type: str
    # The numbers of one place in one plane of the file, for example red, green, and blue.
    samples: int
    pixel_bytes: int
    # The names of the channels, or None for an image of colors.
    channels: list[str] | None
    # Whether the pixels are red, green, and blue. With more than 8 bits, they are channels and still a picture in white light.
    is_rgb: bool
    # How the file stores the pixels: in tiles, in strips or blocks, or only as whole planes.
    layout: str
    # Why no read of this image can work, although other images of the file open.
    refusal: ReadError | None


def is_image(first: bytes) -> bool:
    return is_tiff(first) or vendor_of(first) is not None


class Images:
    def __init__(self, remote: Remote, report: Report, files: Sequence[tuple[str, Range]] = ()) -> None:
        """`files` has the files of a slide in a folder. Each other image is one file."""
        self._remote = remote
        self._report = report
        remote.waits = STORAGE_WAITS
        remote.seek(0)
        self._vendor = MRXS if files else vendor_of(remote.read(16))
        remote.seek(0)
        self._tiff = None if self._vendor else Pages(remote)
        self._frames = frames_of(remote) if self._vendor == ND2 else None
        # The library needs only `read`, `seek`, and `tell`.
        source = cast(IO[bytes], self._tiff or (OneSegment(remote) if self._vendor == CZI else remote))
        # A slide has the calls of the library that this class uses for it.
        self._file = cast(Any, Slide(remote, files) if files else openreadout.open(source, name="image.tif"))
        # What the library reads for one row of an image of a LIF, from its first pixel to its last one.
        self._row_bytes: dict[int, int] = {}
        # Each page of an image and of its levels. A file can put pages with different colors into one image.
        self._pages: dict[int, set[int]] = {}
        # The first page of an image, and then the page of each of its smaller levels.
        self._level_pages: dict[int, list[int]] = {}
        if self._vendor:
            if self._file.format != self._vendor:
                raise ReadError("unsupported", "layout")
            report.format = self._vendor
            for entry in self._file.entries() if self._vendor == LIF else ():
                if entry["kind"] == "image":
                    steps = [
                        (axis["count"] - 1) * axis["bytes_inc"] for axis in (entry["details"] or {})["dimensions"] if axis["axis"] == "x"
                    ]
                    self._row_bytes[entry["image"]] = max(steps, default=0)
        else:
            header, *entries = self._file.entries()
            kind = (header["details"] or {})["sub_format"]
            if kind not in _FORMATS or (_FORMATS[kind] == _NDPI and remote.size > _LARGEST_NDPI):
                raise ReadError("unsupported", "layout")
            report.format = _FORMATS[kind]
            for entry in entries:
                if (image_at := entry.get("image")) is not None:
                    self._pages.setdefault(image_at, set()).add(entry["offset"])
                    if entry["kind"] == "pyramid-level" or image_at not in self._level_pages:
                        self._level_pages.setdefault(image_at, []).append(entry["offset"])
        self._looks: dict[tuple[int, int], _Look] = {}
        # What the pages of each full image tell.
        self._wholes: dict[int, _Look] = {}
        # The tags of the smaller pages that the library can have opened.
        self._opened: list[dict[int, int]] = []
        self._images: dict[str, Image] = {}
        for at, told in enumerate(self._file.images):
            if not (places := self._places(at)):
                continue
            name = told.get("name") or f"Image {at + 1}"
            image = self._image(at, told, places, _free_name(name, self._images))
            self._images[image.name] = image
        refusals = [image.refusal for image in self._images.values()]
        if None not in refusals:
            raise next(filter(None, refusals), ReadError("unsupported", "layout"))

    def answer(self, read: Read) -> bytes:
        match read.kind:
            case "facts":
                return self._facts()
            case "tiles":
                return self._tiles(read)
            case "measure" if isinstance(read.about, InImage):
                return self._measure(read, read.about)
            case "picture" if isinstance(read.about, InPicture):
                return self._picture(read, read.about)
            case _:
                raise ReadError("not_found", "name")

    def _facts(self) -> bytes:
        layouts = {image.layout for image in self._images.values()}
        self._report.layout = layouts.pop() if len(layouts) == 1 else "strips"
        images = [
            {
                "name": image.name,
                "kind": "image",
                "levels": [level._asdict() for level in image.levels],
                "tileSize": TILE,
                "micrometers": image.micrometers,
                "planes": image.planes,
                "times": image.times,
                "pixels": {"kind": "color"}
                if image.channels is None
                else {"kind": "channels", "type": image.type, "channels": [{"name": name, "range": None} for name in image.channels]},
            }
            for image in self._images.values()
        ]
        return json.dumps({"viewer": "tiles", "images": images}).encode()

    def _image(self, at: int, told: Any, places: list[int], name: str) -> Image:
        dtype, samples = np.dtype(self._file.dtype(at)), told["samples_per_pixel"]
        found = self._file.levels(at)
        if min(min(level["size_x"], level["size_y"]) for level in found) <= 0:
            raise ReadError("unsupported", "layout")
        stored = [Level(found[place]["size_x"], found[place]["size_y"]) for place in places]
        levels = list(stored)
        while max(levels[-1]) > TILE:
            levels.append(Level(-(-levels[-1].width // 2), -(-levels[-1].height // 2)))
        refusal = None
        if self._tiff:
            is_gray = self._check_pages(self._tiff, at, dtype.itemsize, stored[-1] if len(levels) > len(stored) else None)
            layout = "tiles" if "tile_width" in self._file.levels(at)[0] else "strips"
        else:
            is_gray = samples == 1
            layout = "tiles" if self._vendor in (CZI, MRXS) else "planes"
            refusal = self._refusal(at, told, dtype.itemsize, stored[-1] if len(levels) > len(stored) else None)
        names = told.get("sample_names")
        is_rgb = not names and not is_gray and samples in (3, 4)
        is_color = is_rgb and dtype == np.uint8 and told["size_c"] == 1
        return Image(
            at,
            name,
            stored,
            places,
            levels,
            told["size_z"],
            told["size_t"],
            _micrometers(told.get("physical_size") or {}),
            f"{dtype.kind}{dtype.itemsize}" if dtype in (np.uint8, np.uint16) else "f4",
            samples,
            samples * dtype.itemsize,
            None if is_color else names or _channel_names(told["channels"], samples, not is_gray),
            is_rgb,
            layout,
            refusal,
        )

    def _places(self, at: int) -> list[int]:
        """The places of the levels of an image that the reader can show, in a file of each format. A photo of the slide has none.

        The label can have the name of a patient. Each read of a pixel takes its level from this list, thus no other code asks what a photo
        is, and no answer tells that one is there."""
        sizes = [(level["size_x"], level["size_y"]) for level in self._file.levels(at)]
        whole = self._look(sizes[0])
        if self._can_show_the_label(at, whole):
            return []
        if self._tiff:
            # A level can be a copy of the full image, and its page is not in the chain.
            copy = _look([self._tiff.tags(page) for page in self._level_pages[at][1:]], sizes[0])
            whole = _Look(whole.pages, *(one or other for one, other in zip(whole[1:], copy[1:], strict=True)))
            if self._can_show_the_label(at, whole):
                return []
        self._wholes[at] = whole
        return [0, *(place for place in range(1, len(sizes)) if self._is_level(at, place, sizes, whole))]

    def _look(self, size: tuple[int, int]) -> _Look:
        """What the pages of a size tell. The file tells only the page of the first plane, and two images of a file can share a page. Thus
        each page of the size counts. A plate has hundreds of images of one size, and this looks at their pages one time."""
        if size not in self._looks:
            self._looks[size] = _look([] if self._tiff is None else [self._tiff.tags(page) for page in self._tiff.of_size(size)], size)
        return self._looks[size]

    def _can_show_the_label(self, at: int, whole: _Look) -> bool:
        """Whether an image is a photo of the label or of the whole slide, or can be one. The name tells it, a mark in a TIFF, or the slide
        of a Leica scanner. Else a picture in colors with no pixel of a scan can be a photo, when a scan or a larger image is beside it."""
        images = self._file.images
        told = images[at]
        # The library gives an image with a plane for each color as three channels, and so the colors of a LIF.
        has_planes = {channel.get("name") for channel in told["channels"]} >= {"Red", "Green", "Blue"}
        is_color = told["samples_per_pixel"] >= 3 or has_planes or whole.is_color
        if (is_color or told["size_c"] == 1) and _PHOTO_NAME.search(told.get("name") or ""):
            return True
        if ((told.get("extra") or {}).get("scn") or {}).get("covers_slide") or whole.is_marked:
            return True
        if not is_color or _is_scan(told):
            return False
        area = told["size_x"] * told["size_y"]
        return any(one["size_x"] * one["size_y"] > area or _is_scan(one) for one in images)

    def _is_level(self, at: int, place: int, sizes: Sequence[tuple[int, int]], whole: _Look) -> bool:
        """Whether a level of an image shows the same as the full image. It has the same proportions. In a TIFF, it also has no mark of a
        photo, and tiles when the full image has them."""
        (width, height), (full_width, full_height) = sizes[place], sizes[0]
        # A writer rounds each side of a level up or down, by one pixel at most.
        if abs(width * full_height - height * full_width) > full_width + full_height:
            return False
        if self._tiff is None:
            return True
        # The library names only the page of the first plane. It takes each other plane from a page of the same size, or refuses it.
        own = _look([self._tiff.tags(page) for page in self._level_pages[at][place : place + 1]], sizes[place])
        looks = [own, self._look(sizes[place])] if whole.pages > 1 else [own]
        return own.pages > 0 and not any(_has_a_photo(look, whole) for look in looks)

    def _check_pages(self, tiff: Pages, at: int, value_bytes: int, smallest: Level | None) -> bool:
        """Refuse what the library shows wrong or cannot hold, and tell whether the image is gray. `smallest` is the level that the reader
        makes other levels from."""
        pages = [tiff.tags(place) for place in sorted(self._pages[at])]
        colors = {tags.get(COLORS) for tags in pages}
        # A page of an LSM has a table of the colors for the screen, and its numbers are the ones of the detector.
        is_gray = colors <= ({_GRAY, _TABLE} if self._report.format == _LSM else {_GRAY})
        if not is_gray and not colors <= {_RGB, _YCBCR}:
            raise ReadError("unsupported", "colors")
        if any(tags[COLORS] == _YCBCR and tags.get(COMPRESSION) not in _WITH_YCBCR for tags in pages):
            raise ReadError("unsupported", "colors")
        for tags in pages:
            # The library can call the samples of a pixel channels, but it still unpacks all of them for one channel.
            stored_pixel = value_bytes * (1 if tags.get(PLANAR) == _ONE_PLANE_FOR_EACH_SAMPLE else tags.get(SAMPLES, 1))
            # The library takes 0 rows for all of them.
            strip = tags[WIDTH] * min(tags[HEIGHT], tags.get(STRIP_ROWS) or tags[HEIGHT])
            unpacked = (tags.get(TILE_WIDTH, 0) * tags.get(TILE_HEIGHT, 0) or strip) * stored_pixel
            if tags.get(COMPRESSION, _NOT_COMPRESSED) != _NOT_COMPRESSED and not self._is_in_parts(tags) and unpacked > STRIP_BYTES:
                raise ReadError("too-large", "address_space", needed=unpacked)
            if refusal := _too_large(tags[WIDTH], smallest, stored_pixel):
                raise refusal
        return is_gray

    def _is_in_parts(self, tags: dict[int, int]) -> bool:
        """Whether the library unpacks a page of Hamamatsu by its restart marks. It does so only for one JPEG picture in one strip."""
        return (
            self._report.format == _NDPI
            and tags.get(COMPRESSION) == _JPEG
            and tags.get(RESTARTS, 0) > 1
            and tags.get(STRIPS) == 1
            and TILE_WIDTH not in tags
        )

    def _refusal(self, at: int, told: Any, value_bytes: int, smallest: Level | None) -> ReadError | None:
        """Why an image of a microscope does not open."""
        extra = told.get("extra") or {}
        # The library does not decode the times of single photons, and it gives 0 for a channel that is not there.
        if "flim" in extra or extra.get("absent_channels"):
            return ReadError("unsupported", "decode")
        samples, channels = told["samples_per_pixel"], told["size_c"]
        if self._vendor == MRXS:
            return _too_large(told["size_x"], smallest, samples)
        # The library turns only three samples into red, green, and blue.
        if samples not in (1, 3):
            return ReadError("unsupported", "colors")
        if self._vendor == CZI:
            return _too_large(told["size_x"], smallest, samples * value_bytes)
        plane = told["size_x"] * told["size_y"] * samples * value_bytes
        if self._frames:
            if self._frames.is_lossy:
                return ReadError("unsupported", "compression")
            # The channels do not have the same count of samples.
            if self._frames.components != channels * samples:
                return ReadError("unsupported", "layout")
            # A frame of an ND2 holds all its channels.
            plane = max(plane * channels, self._frames.frame_bytes)
        elif self._vendor == GEL:
            pass
        # The library reads each channel of a LIF in the type of the first one. It tells the count of bits only when all channels agree.
        elif channels > 1 and "bits_significant" not in extra:
            return ReadError("unsupported", "layout")
        else:
            plane = max(plane, self._row_bytes.get(at, 0))
        return ReadError("too-large", "address_space", needed=plane) if plane > WHOLE_PLANE_BYTES else None

    def _asked(self, read: Read) -> Image:
        if (image := self._images.get(read.name)) is None:
            raise ReadError("not_found", "name")
        if image.refusal:
            raise image.refusal
        if read.level >= len(image.levels) or read.plane >= image.planes or read.time >= image.times:
            raise ReadError("not_found", "name")
        return image

    def _measure(self, read: Read, about: InImage) -> bytes:
        image = self._asked(read)
        if image.channels is None or image.is_rgb:
            raise ReadError("unsupported", "colors")
        channels = (*read.channels, *([about.objects.channel] if about.objects else []))
        if any(channel >= len(image.channels) for channel in channels):
            raise ReadError("not_found", "name")

        return measure(image.levels, image.pixel_bytes, read, about, partial(self._channel, image, read))

    def _channel(self, image: Image, read: Read, level: int, channel: int, box: Box) -> Array:
        return self._at(image, read, level, channel // image.samples, box)[..., channel % image.samples]

    def _at(self, image: Image, read: Read, level: int, channel: int, box: Box) -> Array:
        self._report.layout = "made" if level >= len(image.stored) else image.layout
        return self._pixels(image, replace(read, level=level), channel, box)

    def _picture(self, read: Read, about: InPicture) -> bytes:
        image = self._asked(read)
        if bool(about.lights) != (image.channels is not None) or any(light.channel >= len(image.channels or ()) for light in about.lights):
            raise ReadError("not_found", "name")
        pixels = partial(self._at if image.channels is None else self._channel, image, read)
        return picture(image.levels, image.pixel_bytes, about, image.is_rgb, pixels)

    def _tiles(self, read: Read) -> bytes:
        image = self._asked(read)
        width, height = image.levels[read.level]
        if (
            any(column * TILE >= width or row * TILE >= height for column, row in read.places)
            or bool(read.channels) != (image.channels is not None)
            or any(channel >= len(image.channels or ()) for channel in read.channels)
        ):
            raise ReadError("not_found", "name")
        self._report.layout = "made" if read.level >= len(image.stored) else image.layout
        boxes = [Box(x * TILE, y * TILE, min((x + 1) * TILE, width), min((y + 1) * TILE, height)) for x, y in read.places]
        wanted = sorted({channel // image.samples for channel in read.channels}) or [0]
        if image.channels is not None:
            boxes = _first_that_fit(boxes, len(read.channels), np.dtype(image.type).itemsize)
        # One channel after the other, because a plane of a microscope can take all the memory that there is for one.
        parts = [self._parts(image, read, channel, boxes) for channel in wanted]
        sizes: list[dict[str, int]] = []
        arrays: dict[str, Array] = {}
        size = _TOLD_BYTES
        for box, *planes in zip(boxes, *parts, strict=True):
            tile = _encoded(image, read.channels, dict(zip(wanted, planes, strict=True)))
            size += _told_bytes(len(tile), sum(array.nbytes for array in tile))
            if size > ANSWER_BYTES:
                if not sizes:
                    raise ReadError("too-large", "answer_size", needed=size)
                break
            arrays.update({f"{len(sizes)}/{at}": array for at, array in enumerate(tile)})
            sizes.append({"width": box.end_x - box.x, "height": box.end_y - box.y})
        return binary({"tiles": sizes}, arrays)

    def _parts(self, image: Image, read: Read, channel: int, boxes: Sequence[Box]) -> Iterator[Array]:
        """The pixels of each box. The tiles of a view come from one read, thus the library unpacks a strip that they share one time. Tiles
        that are far apart do not, because the box around them can hold far more pixels than they do. The library reads a whole plane in
        each case, thus one read is enough for it."""
        left, top, right, bottom = zip(*boxes, strict=True)
        cover = Box(min(left), min(top), max(right), max(bottom))
        is_near = cover.area <= 2 * sum(box.area for box in set(boxes)) and cover.area * image.pixel_bytes <= BAND_BYTES
        if not is_near and image.layout != "planes":
            counts = Counter(boxes)
            kept: dict[Box, Array] = {}
            for box in boxes:
                if box in kept:
                    yield kept[box]
                    continue
                tile = self._pixels(image, read, channel, box)
                if counts[box] > 1:
                    kept[box] = tile
                yield tile
            return
        pixels = self._pixels(image, read, channel, cover)
        parts = [pixels[box.y - cover.y : box.end_y - cover.y, box.x - cover.x : box.end_x - cover.x].copy() for box in boxes]
        # The next channel needs this memory.
        del pixels
        yield from parts

    def _plan_tiff(self, image: Image, read: Read, level: int, channel: int, box: Box) -> bool:
        """Prefetch the strip or tile byte ranges of a known TIFF page in parallel when they fit in one band."""
        if not self._tiff or channel != 0 or read.plane != 0 or read.time != 0:
            return False
        page_at = image.places[level]
        pages = self._level_pages.get(image.at, ())
        if page_at >= len(pages):
            return False
        place = pages[page_at]
        tags = self._tiff.tags(place)
        if (tags[WIDTH], tags[HEIGHT]) != image.stored[level] or self._is_in_parts(tags):
            return False
        ranges = self._tiff.chunk_ranges(place, box.x, box.y, box.end_x, box.end_y, image.pixel_bytes)
        if not ranges:
            return False
        size = self._remote.size
        # Merge adjacent strips/tiles before aligning outer endpoints to OpenReadout's 64 KiB buffer page.
        merged: list[Range] = []
        for start, end in sorted(ranges):
            if merged and start - merged[-1][1] <= _READER_PAGE:
                merged[-1] = (merged[-1][0], max(merged[-1][1], end))
            else:
                merged.append((start, end))
        aligned = [(start & ~(_READER_PAGE - 1), min(size, -(-end // _READER_PAGE) * _READER_PAGE)) for start, end in merged]
        wanted = joined(aligned)
        if sum(end - start for start, end in wanted) > BAND_BYTES + 2 * _READER_PAGE:
            return False
        self._remote.plan(wanted)
        return True

    def _pixels(self, image: Image, read: Read, channel: int, box: Box) -> Array:
        """The pixels of a box of a level, as rows, columns, and samples."""

        def stored(level: int, box: Box) -> Array:
            region = (box.x, box.y, box.end_x - box.x, box.end_y - box.y)
            planned = self._plan_tiff(image, read, level, channel, box)
            try:
                pixels: Array = self._file.read_plane(
                    image=image.at, c=channel, z=read.plane, t=read.time, level=image.places[level], region=region
                )
            finally:
                if planned:
                    self._remote.plan(())
            if self._tiff and level:
                # Each plane can have its own page for a level, and only now the reader can know it. No pixel of a photo goes out.
                self._opened += [self._tiff.tags(page) for page in self._tiff.opened()]
                if _has_a_photo(_look(self._opened, image.stored[level]), self._wholes[image.at]):
                    raise ReadError("unsupported", "layout")
            return pixels.reshape(region[3], region[2], image.samples)

        if read.level < len(image.stored):
            return stored(read.level, box)
        last = len(image.stored) - 1
        scale = 1 << (read.level - last)
        x, y = box.x * scale, box.y * scale
        end_x, end_y = min(box.end_x * scale, image.stored[last].width), min(box.end_y * scale, image.stored[last].height)
        dtype = np.dtype(self._file.dtype(image.at))
        columns = np.arange(0, end_x - x, scale)
        # The sums of a very wide row come in pieces of this width, because they take up to 8 times its memory.
        piece = max(1, _SUM_NUMBERS // (scale * image.samples)) * scale
        widths = np.diff(columns, append=end_x - x)[:, None]
        # Keep each strip-TIFF band within BAND_BYTES of full-width rows so parallel range prefetch covers the whole band.
        row_width = image.stored[last].width if image.layout == "strips" else end_x - x
        # One row of squares of a wide image can be larger than a band. Its squares then come in parts. The scale is a power of 2.
        rows = BAND_BYTES // (row_width * image.pixel_bytes)
        part = min(scale, 1 << (rows.bit_length() - 1))
        # Each call for a whole plane reads all of it, thus there is one band.
        rows = box.area * scale * scale if image.layout == "planes" else rows // part * part
        squares: list[Array] = []
        # Exact uint16 vertical sums for 8-bit images when `part` rows cannot overflow (256 * 255 = 65,280 <= 65,535).
        use_u16 = dtype == np.uint8 and part <= 256
        row_dtype: Any = np.uint16 if use_u16 else "f8"
        sum_dtype: Any = np.uint64 if use_u16 else "f8"
        # The sums of one row of squares. The sums of all of them can need 8 times the memory of the answer.
        sums, height = np.zeros((len(columns), image.samples), dtype=sum_dtype), 0
        cut_len = min(piece, end_x - x)
        cuts = np.arange(0, cut_len, scale)
        for top in range(y, end_y, rows):
            pixels = stored(last, Box(x, top, end_x, min(top + rows, end_y)))
            for at in range(0, len(pixels), part):
                for left in range(0, end_x - x, piece):
                    summed = pixels[at : at + part, left : left + piece].sum(axis=0, dtype=row_dtype)
                    row_cuts = cuts if len(summed) == cut_len else np.arange(0, len(summed), scale)
                    sums[left // scale : (left + piece) // scale] += np.add.reduceat(summed, row_cuts, axis=0, dtype=sum_dtype)
                height += min(part, len(pixels) - at)
                if height == scale or top + at + part >= end_y:
                    means = sums / (height * widths)
                    squares.append((np.rint(means) if dtype.kind in "iu" else means).astype(dtype))
                    sums, height = np.zeros_like(sums), 0
            # Two bands do not fit beside a large strip.
            del pixels
        return np.stack(squares)


def _look(pages: Iterable[dict[int, int]], size: tuple[int, int]) -> _Look:
    """What the pages tell that have a size."""
    found = [tags for tags in pages if (tags[WIDTH], tags[HEIGHT]) == size]
    in_tiles = sum(TILE_WIDTH in tags for tags in found)
    return _Look(
        len(found),
        any(tags.get(PURPOSE, 0) & _PHOTO_PURPOSE for tags in found),
        any(tags.get(COLORS) in (_RGB, _YCBCR) for tags in found),
        in_tiles > 0,
        in_tiles < len(found),
    )


def _has_a_photo(level: _Look, whole: _Look) -> bool:
    """Whether a page of a level is a photo of the slide, beside the pages of the full image. A scanner writes a photo in strips."""
    return level.is_marked or (whole.has_tiles and level.has_strips)


def _is_scan(told: Any) -> bool:
    size = _micrometers(told.get("physical_size") or {})
    return size is not None and size <= _SCANNED_PIXEL


def _too_large(width: int, smallest: Level | None, pixel_bytes: int) -> ReadError | None:
    """The refusal of an image whose rows or whose smallest level do not fit."""
    # One row of an image, and one tile of an answer.
    if (least := max(width, TILE * TILE) * pixel_bytes) > BAND_BYTES:
        return ReadError("too-large", "address_space", needed=least)
    # A tile of a level that the reader makes can need the whole smallest level.
    if smallest and (needed := smallest.width * smallest.height * pixel_bytes) > PLANE_BYTES:
        return ReadError("too-large", "address_space", needed=needed)
    return None


def _told_bytes(arrays: int, pixels: int) -> int:
    """What a tile takes of an answer, at most."""
    return _TOLD_BYTES * (1 + arrays) + pixels


def _first_that_fit(boxes: list[Box], channels: int, value_bytes: int) -> list[Box]:
    """The first tiles whose numbers fit into an answer. The reader knows this before it reads a pixel."""
    sizes = np.cumsum([_told_bytes(channels, box.area * channels * value_bytes) for box in boxes]) + _TOLD_BYTES
    if sizes[0] > ANSWER_BYTES:
        raise ReadError("too-large", "answer_size", needed=int(sizes[0]))
    return boxes[: int(np.searchsorted(sizes, ANSWER_BYTES, side="right"))]


def _encoded(image: Image, channels: tuple[int, ...], planes: dict[int, Array]) -> list[Array]:
    """The JPEG picture of a tile, or the numbers of each asked channel."""
    if image.channels is None:
        return [np.frombuffer(jpeg(planes[0][..., :3]), "u1")]
    return [planes[channel // image.samples][..., channel % image.samples].astype(f"<{image.type}").ravel() for channel in channels]


def jpeg(pixels: Array) -> bytes:
    out = io.BytesIO()
    Picture.fromarray(pixels).save(out, "JPEG", quality=_JPEG_QUALITY)
    return out.getvalue()


def _free_name(name: str, taken: dict[str, Image]) -> str:
    free, number = name, 2
    while free in taken:
        free, number = f"{name} ({number})", number + 1
    return free


def _channel_names(channels: list[Any], samples: int, is_rgb: bool) -> list[str]:
    if samples == 1:
        return [channel.get("name") or f"Channel {at + 1}" for at, channel in enumerate(channels)]
    if is_rgb and len(channels) == 1 and samples <= len(_RGB_NAMES):
        return list(_RGB_NAMES[:samples])
    return [f"Channel {at + 1}" for at in range(len(channels) * samples)]


def _micrometers(size: Any) -> float | None:
    """One size for both axes. A wrong scale bar is worse than none."""
    x, y = size.get("x"), size.get("y")
    return x if size.get("unit") == "µm" and x and y and 0 < x < float("inf") and abs(x - y) <= 0.01 * max(x, y) else None
