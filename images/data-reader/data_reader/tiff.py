"""The tags of the pages of a TIFF file. The library that decodes the pixels does not tell the kind of the colors or the size of a strip."""

import struct
from bisect import bisect_left

from data_reader.errors import ReadError
from data_reader.limits import MIB
from data_reader.remote import Range, Remote

WIDTH, HEIGHT, COMPRESSION, COLORS, SAMPLES, STRIP_ROWS, PLANAR, TILE_WIDTH, TILE_HEIGHT = 256, 257, 259, 262, 277, 278, 284, 322, 323
PURPOSE = 254
_SMALLER = 330
# A page names at most this many smaller ones. Each one halves the sides, thus 32 are more than any image has.
_MOST_SMALLER = 32
_NEEDED = {PURPOSE, WIDTH, HEIGHT, COMPRESSION, COLORS, SAMPLES, STRIP_ROWS, PLANAR, TILE_WIDTH, TILE_HEIGHT}
# The places of the restart marks in the one JPEG picture of a page of Hamamatsu. The library unpacks only the parts that a read needs.
RESTARTS = 65426
STRIPS = 273
STRIP_COUNTS = 279
TILE_OFFSETS = 324
TILE_COUNTS = 325
_NOT_COMPRESSED = 1
_ONE_PLANE_FOR_EACH_SAMPLE = 2
_MAX_INDEX_BYTES = 4 * MIB
_FIRST_BYTES = (b"II*\0", b"MM\0*", b"II+\0", b"MM\0+")
_MOST_TAGS = 4096
# Pages can lie over each other, thus a small file can have very many tags. 50,000 pages with 20 tags fit, also in a BigTIFF.
_MOST_BYTES = 32 * MIB
# What Python takes for a page beside its tags.
_PAGE_BYTES = 256


def is_tiff(first: bytes) -> bool:
    return first[:4] in _FIRST_BYTES


class Pages:
    """The file as the library reads it. The library walks from page to page, and this object keeps the tags of each page that goes by.
    Another walk would fetch a file with many pages two times."""

    def __init__(self, remote: Remote) -> None:
        self._remote = remote
        remote.seek(0)
        first = remote.read(16)
        order = "<" if first[:2] == b"II" else ">"
        big = first[2:4] in (b"+\0", b"\0+")
        self._count = struct.Struct(order + ("Q" if big else "H"))
        self._entry = struct.Struct(order + ("HHQ8s" if big else "HHI4s"))
        self._place = struct.Struct(order + ("Q" if big else "I"))
        self._forms = {3: struct.Struct(order + "H"), 4: struct.Struct(order + "I"), **({16: struct.Struct(order + "Q")} if big else {})}
        self._entries: dict[int, bytes] = {}
        self._of_size: dict[tuple[int, int], list[int]] = {}
        # The smaller pages that each page names, and the parts of the file that the library read.
        self._smaller: dict[int, list[int]] = {}
        self._has_smaller = False
        self._sorted: list[int] = []
        self._read: list[Range] = []
        # The count of the pages that `_sorted` knows, and of the reads that `opened` told.
        self._known = self._told = 0
        # The entries of the smaller pages, beside the ones of the chain.
        self._small: dict[int, bytes] = {}
        self._kept = 0
        self._next: int = self._place.unpack_from(first, 8 if big else 4)[0]
        remote.seek(0)

    def seek(self, offset: int, whence: int = 0) -> int:
        return self._remote.seek(offset, whence)

    def tell(self) -> int:
        return self._remote.tell()

    def read(self, count: int = -1) -> bytes:
        if not self._next and not self._has_smaller:
            return self._remote.read(count)
        start = self._remote.tell()
        data = self._remote.read(count)
        end = self._remote.tell()
        if self._has_smaller:
            self._read.append((start, end))
        # The last page has 0 for the place of the next one.
        moved = False
        while self._next and start <= self._next < end and self._next not in self._entries:
            place = self._next
            self._entries[place], self._next = self._page(place)
            # The library reads this list now too, thus it costs no other request.
            smaller = self._smaller_of(self._entries[place])
            self._smaller[place] = smaller
            if smaller:
                self._has_smaller = True
            moved = True
        if moved:
            self._remote.seek(end)
        return data

    def _page(self, place: int) -> tuple[bytes, int]:
        """The entries of a page, and the place of the next page."""
        self._remote.seek(place)
        head = self._remote.read(self._count.size)
        count = self._count.unpack(head)[0] if len(head) == self._count.size else _MOST_TAGS + 1
        size = count * self._entry.size
        data = self._remote.read(size + self._place.size) if count <= _MOST_TAGS else b""
        if count > _MOST_TAGS or len(data) != size + self._place.size:
            # The library can hide an error of a read, and the decoder looks here.
            self._remote.error = ReadError("unsupported", "layout")
            raise self._remote.error
        self._kept += size + _PAGE_BYTES
        if self._kept > _MOST_BYTES:
            self._remote.error = ReadError("too-large", "address_space", needed=self._kept)
            raise self._remote.error
        return data[:size], self._place.unpack_from(data, size)[0]

    def _smaller_of(self, entries: bytes) -> list[int]:
        found = [entry for entry in self._entry.iter_unpack(entries) if entry[0] == _SMALLER]
        if not found:
            return []
        [(_, form, length, value), *more] = found
        number = self._place if form in (16, 18) else struct.Struct(f"{self._place.format[0]}I")
        size = length * number.size
        # Another reader can understand such a list in another way, and the reader must know each page of it.
        if more or form not in ((4, 13, 16, 18) if 16 in self._forms else (4, 13)) or length > _MOST_SMALLER:
            self._remote.error = ReadError("unsupported", "layout")
            raise self._remote.error
        if size > len(value):
            self._remote.seek(self._place.unpack(value)[0])
            value = self._remote.read(size)
        # No page is at 0, and a program that stopped early leaves a 0 here.
        return [place for (place,) in number.iter_unpack(value[:size]) if place]

    def opened(self) -> set[int]:
        """The smaller pages that the library can have opened since the last call, from the parts of the file that it read. It does not tell
        which ones."""
        if self._known != len(self._smaller):
            # A new page can name a smaller one that an earlier read had.
            self._known, self._told = len(self._smaller), 0
            self._sorted = sorted({place for smaller in self._smaller.values() for place in smaller})
        places, read, self._told = self._sorted, self._read[self._told :], len(self._read)
        return {place for start, end in read for place in places[bisect_left(places, start) : bisect_left(places, end)]}

    def of_size(self, size: tuple[int, int]) -> list[int]:
        """The pages of the file with this width and height, without the ones that only another page names."""
        if not self._of_size:
            for place, entries in self._entries.items():
                sides = {
                    tag: self._forms[form].unpack_from(value)[0]
                    for tag, form, length, value in self._entry.iter_unpack(entries)
                    if tag in (WIDTH, HEIGHT) and form in self._forms and length
                }
                self._of_size.setdefault((sides.get(WIDTH, 0), sides.get(HEIGHT, 0)), []).append(place)
        return self._of_size.get(size, [])

    def _is_there(self, form: int, length: int, value: bytes) -> bool:
        """Whether the library can read these numbers. It leaves out a tag whose numbers are not in the file."""
        if form not in self._forms:
            return False
        size = length * self._forms[form].size
        return size <= len(value) or self._place.unpack(value)[0] + size <= self._remote.size

    def tags(self, place: int) -> dict[int, int]:
        """The tags that the reader needs, and the counts of the strips and of the restart marks. The library could understand a
        doubtful tag in another way, thus such a page is refused."""
        if place not in self._entries and place not in self._small:
            self._small[place] = self._page(place)[0]
        entries = self._entries[place] if place in self._entries else self._small[place]
        found: dict[int, int] = {}
        for tag, form, length, value in self._entry.iter_unpack(entries):
            if tag in (RESTARTS, STRIPS):
                if tag in found:
                    raise ReadError("unsupported", "layout")
                found[tag] = length if self._is_there(form, length, value) else 0
            if tag in _NEEDED:
                if tag in found or form not in self._forms or length != 1:
                    raise ReadError("unsupported", "layout")
                found[tag] = self._forms[form].unpack_from(value)[0]
        # Each bound of a size multiplies these numbers.
        if not found.get(WIDTH) or not found.get(HEIGHT) or found.get(SAMPLES) == 0:
            raise ReadError("unsupported", "layout")
        return found

    def _array_slice(self, entry: tuple[int, int, bytes], start: int, stop: int) -> list[int] | None:
        """Read indices `[start, stop)` of an integer array tag without loading unrelated entries."""
        form, length, value = entry
        if form not in self._forms or start < 0 or stop > length or start >= stop:
            return None
        fmt = self._forms[form]
        item_size = fmt.size
        need = (stop - start) * item_size
        if need > _MAX_INDEX_BYTES:
            return None
        total = length * item_size
        if total <= len(value):
            raw = value[start * item_size : stop * item_size]
        else:
            base = self._place.unpack(value)[0]
            if base + total > self._remote.size:
                return None
            pos = self._remote.tell()
            self._remote.seek(base + start * item_size)
            raw = self._remote.read(need)
            self._remote.seek(pos)
            if len(raw) != need:
                return None
        return [number for (number,) in fmt.iter_unpack(raw)]

    def chunk_ranges(self, place: int, x: int, y: int, end_x: int, end_y: int, pixel_bytes: int) -> list[Range]:
        """Byte ranges in the file for the strips or tiles covering `(x, y, end_x, end_y)` of page `place`."""
        entries = self._entries.get(place) or self._small.get(place)
        if entries is None or x >= end_x or y >= end_y:
            return []
        tags = self.tags(place)
        if tags.get(PLANAR) == _ONE_PLANE_FOR_EACH_SAMPLE and tags.get(SAMPLES, 1) > 1:
            return []
        arrays: dict[int, tuple[int, int, bytes]] = {}
        for tag, form, length, value in self._entry.iter_unpack(entries):
            if tag in (STRIPS, STRIP_COUNTS, TILE_OFFSETS, TILE_COUNTS):
                if tag in arrays:
                    return []
                arrays[tag] = (form, length, value)
        if TILE_WIDTH in tags and TILE_HEIGHT in tags:
            tw, th = tags[TILE_WIDTH], tags[TILE_HEIGHT]
            off_entry, cnt_entry = arrays.get(TILE_OFFSETS), arrays.get(TILE_COUNTS)
            if tw <= 0 or th <= 0 or off_entry is None or cnt_entry is None:
                return []
            tiles_x = -(-tags[WIDTH] // tw)
            tx0, tx1 = x // tw, (end_x - 1) // tw
            ty0, ty1 = y // th, (end_y - 1) // th
            ranges: list[Range] = []
            for ty in range(ty0, ty1 + 1):
                first = ty * tiles_x + tx0
                stop = ty * tiles_x + tx1 + 1
                offs = self._array_slice(off_entry, first, stop)
                cnts = self._array_slice(cnt_entry, first, stop)
                if offs is None or cnts is None:
                    return []
                for off, cnt in zip(offs, cnts, strict=True):
                    if cnt <= 0 or off < 0 or off + cnt > self._remote.size:
                        return []
                    ranges.append((off, off + cnt))
            return ranges
        off_entry, cnt_entry = arrays.get(STRIPS), arrays.get(STRIP_COUNTS)
        if off_entry is None or cnt_entry is None:
            return []
        height = tags[HEIGHT]
        rps = tags.get(STRIP_ROWS) or height
        first, last = y // rps, (end_y - 1) // rps
        offs = self._array_slice(off_entry, first, last + 1)
        cnts = self._array_slice(cnt_entry, first, last + 1)
        if offs is None or cnts is None:
            return []
        uncompressed = tags.get(COMPRESSION, _NOT_COMPRESSED) == _NOT_COMPRESSED
        row_stride = tags[WIDTH] * pixel_bytes
        ranges = []
        for idx, (off, cnt) in enumerate(zip(offs, cnts, strict=True), start=first):
            if cnt <= 0 or off < 0 or off + cnt > self._remote.size:
                return []
            strip_start = idx * rps
            strip_rows = min(rps, height - strip_start)
            if uncompressed and cnt == strip_rows * row_stride:
                r0 = max(y, strip_start) - strip_start
                r1 = min(end_y, strip_start + strip_rows) - strip_start
                ranges.append((off + r0 * row_stride, off + r1 * row_stride))
            else:
                ranges.append((off, off + cnt))
        return ranges
