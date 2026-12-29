"""The files of microscope vendors that hold many images. OpenReadout reads them, and this module holds what only they need."""

import re
import struct
from typing import NamedTuple

from data_reader.errors import ReadError
from data_reader.limits import DIRECTORY_BYTES, MIB
from data_reader.remote import Remote

CZI, ND2, LIF, GEL = "czi", "nd2", "lif", "biorad-scn"

_CZI_FIRST = b"ZISRAWFILE"
_CHUNK_MARK = 0x0ABECEDA
_ND2_FIRST = struct.pack("<I", _CHUNK_MARK)
# A gel of Bio-Rad is a message of many parts, and the library finds what the message holds.
_GEL_FIRST = b"MIME-Version: "
# A LIF file starts with a block of XML: its mark, its size, and a second mark.
_LIF_FIRST, _LIF_SECOND = struct.pack("<I", 0x70), b"\x2a"

# A chunk of an ND2 file has this mark, the size of its name, and the size of what comes after the name.
_CHUNK_HEAD = struct.Struct("<IIQ")
_MAP = b"ND2 FILEMAP SIGNATURE NAME 0001!"
_NEW_ATTRIBUTES, _OLD_ATTRIBUTES, _ATTRIBUTES_BYTES = b"ImageAttributesLV!", b"ImageAttributes!", 1 * MIB
# A number of the attributes is a named value of 4 bytes in a new file, and XML in an old one. The patterns are ready before the lock,
# because Python loads the codec of the names at its first use.
_NUMBERS = {
    name: (
        re.compile(rb"[\x02\x03]" + re.escape(bytes([len(name) + 1]) + f"{name}\0".encode("utf-16-le")) + rb"(.{4})", re.DOTALL),
        re.compile(rf'<{name} [^>]*value="(\d{{1,10}})"'.encode()),
    )
    for name in ("uiWidth", "uiWidthBytes", "uiHeight", "uiComp", "uiBpcInMemory", "eCompression")
}
_NOT_COMPRESSED = 2
_WITHOUT_LOSS = (0, _NOT_COMPRESSED)

# The head of a segment of a CZI file has 32 bytes, and the size of the segment is at this place.
_SEGMENT_HEAD = 32
_SIZE_START, _SIZE_END = 16, 24
_DIRECTORY = b"ZISRAWDIRECTORY\0"
# In the head of the file, the place of the directory.
_DIRECTORY_PLACE = _SEGMENT_HEAD + 52
# A directory has the count of its entries, some unused bytes, and then the entries. An entry has a part for each of its dimensions.
_ENTRIES_START = 128
_ENTRY_MARK, _ENTRY_BYTES, _DIMENSIONS_PLACE = b"DV", 32, 28
_DIMENSION_BYTES, _MOST_DIMENSIONS = 20, 32


def vendor_of(first: bytes) -> str | None:
    """The format of a file, from its first 16 bytes."""
    if first.startswith(_CZI_FIRST):
        return CZI
    if first.startswith(_ND2_FIRST):
        return ND2
    if first.startswith(_GEL_FIRST):
        return GEL
    return LIF if first.startswith(_LIF_FIRST) and first[8:9] == _LIF_SECOND else None


class Frames(NamedTuple):
    """What an ND2 file says about each of its frames."""

    components: int
    frame_bytes: int
    is_lossy: bool


def frames_of(remote: Remote) -> Frames:
    """The attributes of an ND2 file. Its map has the place of each chunk, and the end of the file has the place of the map.

    The library would go through the whole file when the map is broken. Thus a file with such a map is refused.
    """
    remote.seek(remote.size - 8)
    places = _chunk(remote, int.from_bytes(remote.read(8), "little"), _MAP, DIRECTORY_BYTES)
    found: dict[bytes, int] = {}
    at = 0
    # Each entry is a name that ends with `!`, a place, and a size.
    while (end := places.find(b"!", at) + 1) and end + 16 <= len(places) and _NEW_ATTRIBUTES not in found:
        if (name := places[at:end]) in (_NEW_ATTRIBUTES, _OLD_ATTRIBUTES):
            found.setdefault(name, int.from_bytes(places[end : end + 8], "little"))
        at = end + 16
    # The library takes the new form when a file has both.
    name = _NEW_ATTRIBUTES if _NEW_ATTRIBUTES in found else _OLD_ATTRIBUTES
    if name not in found:
        raise ReadError("unsupported", "layout")
    text = _chunk(remote, found[name], name, _ATTRIBUTES_BYTES)
    remote.seek(0)
    components, bits, width = (_number(text, name) for name in ("uiComp", "uiBpcInMemory", "uiWidth"))
    row = _number(text, "uiWidthBytes", 0) or width * components * -(-bits // 8)
    return Frames(components, row * _number(text, "uiHeight"), _number(text, "eCompression", _NOT_COMPRESSED) not in _WITHOUT_LOSS)


def _chunk(remote: Remote, place: int, name: bytes, most: int) -> bytes:
    remote.seek(place)
    mark, name_bytes, size = _CHUNK_HEAD.unpack(remote.read(_CHUNK_HEAD.size).ljust(_CHUNK_HEAD.size, b"\0"))
    if mark != _CHUNK_MARK or name_bytes + size > remote.size - remote.tell():
        raise ReadError("unsupported", "layout")
    if name_bytes + size > most:
        raise ReadError("too-large", "address_space", needed=name_bytes + size)
    # A name can have zeros after it.
    if remote.read(name_bytes).rstrip(b"\0") != name:
        raise ReadError("unsupported", "layout")
    return remote.read(size)


def _number(text: bytes, name: str, missing: int | None = None) -> int:
    in_new, in_old = _NUMBERS[name]
    found = [int.from_bytes(value, "little") for value in in_new.findall(text)] or [int(value) for value in in_old.findall(text)]
    if not found and missing is not None:
        return missing
    # The library could take another one of two numbers.
    if len(found) != 1:
        raise ReadError("unsupported", "layout")
    return found[0]


class OneSegment:
    """A CZI file whose first segment spans the file.

    The library walks from segment to segment when it opens a file, and each step is a request to the storage. Only a listing and a check
    of the file need this walk. The directory at the end of the file has the place of each block.

    The library would also use the walk to repair a broken directory. Without it, the blocks after a broken entry would show as 0. Thus a
    file with such a directory is refused.
    """

    def __init__(self, remote: Remote) -> None:
        _check_directory(remote)
        self._remote = remote
        self._size = struct.pack("<q", remote.size - _SEGMENT_HEAD)

    def seek(self, offset: int, whence: int = 0) -> int:
        return self._remote.seek(offset, whence)

    def tell(self) -> int:
        return self._remote.tell()

    def read(self, count: int = -1) -> bytes:
        start = self._remote.tell()
        data = self._remote.read(count)
        if start >= _SIZE_END:
            return data
        size = self._size[max(0, start - _SIZE_START) : max(0, start + len(data) - _SIZE_START)]
        return data[: max(0, _SIZE_START - start)] + size + data[_SIZE_END - start :]


def _check_directory(remote: Remote) -> None:
    remote.seek(_DIRECTORY_PLACE)
    [place] = struct.unpack("<q", remote.read(8).ljust(8, b"\0"))
    remote.seek(max(0, place))
    name, _, size = struct.unpack("<16sqq", remote.read(_SEGMENT_HEAD).ljust(_SEGMENT_HEAD, b"\0"))
    if name != _DIRECTORY or not _ENTRIES_START <= size <= remote.size - remote.tell():
        raise ReadError("unsupported", "layout")
    if size > DIRECTORY_BYTES:
        raise ReadError("too-large", "address_space", needed=size)
    data = remote.read(size)
    at = _ENTRIES_START
    for _ in range(int.from_bytes(data[:4], "little")):
        if at + _ENTRY_BYTES > size or data[at : at + 2] != _ENTRY_MARK:
            raise ReadError("unsupported", "layout")
        dimensions = int.from_bytes(data[at + _DIMENSIONS_PLACE : at + _ENTRY_BYTES], "little")
        at += _ENTRY_BYTES + dimensions * _DIMENSION_BYTES
        if dimensions > _MOST_DIMENSIONS or at > size:
            raise ReadError("unsupported", "layout")
    # The count is too small, and the library would leave the other blocks out.
    if data[at : at + 2] == _ENTRY_MARK:
        raise ReadError("unsupported", "layout")
    remote.seek(0)
