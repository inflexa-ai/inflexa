"""Files in BGZF, a gzip of small blocks, and the indexes that tell which blocks have the records of a place (BAI, TBI, and CSI).

`htslib` does the same, but it opens its files itself, and the locked process can open none.
"""

import struct
import zlib
from collections.abc import Iterator, Sequence
from typing import NamedTuple

from data_reader.errors import ReadError
from data_reader.limits import INDEX_BYTES, KIB, MIB, UNPACKED_BYTES
from data_reader.remote import Range, Remote

_MAGIC = b"\x1f\x8b\x08\x04"
_HEAD, _TAIL = 12, 8
# The size of a block has 16 bits, packed and unpacked.
_BLOCK = 1 << 16
# The empty block that ends each whole file.
END = bytes.fromhex("1f8b08040000000000ff0600424302001b0003000000000000000000")
# The packed bytes in memory at the same time: few for a head or a short place, and more while the read goes on. Then the unpacked bytes of
# one piece.
_FIRST_BATCH_BYTES, _BATCH_BYTES, PIECE_BYTES = 256 * KIB, 64 * MIB, 16 * MIB
# The bins of a BAI and of a TBI: the bits of the smallest one, and the levels above it.
_SHIFT, _LEVELS = 14, 5


class Span(NamedTuple):
    """Records from one place of the unpacked file up to another one. A place is the start of a block, then 16 bits for the place in it."""

    start: int
    end: int


def is_bgzf(first: bytes) -> bool:
    return first.startswith(_MAGIC) and first[12:14] == b"BC"


def is_whole(remote: Remote, file: Range) -> bool:
    """Whether the file has its end. The last records of a file that is cut are gone with no other sign."""
    remote.seek(max(file[0], file[1] - len(END)))
    return remote.read(len(END)) == END


def whole(file: Range) -> Span:
    return Span(0, (file[1] - file[0]) << 16)


def starts_with(remote: Remote, file: Range, mark: bytes) -> bool:
    return next((part for _, part in unpacked(remote, file, [whole(file)], 1)), b"").startswith(mark)


def after(remote: Remote, file: Range, place: int, count: int) -> bytes:
    """The first bytes after a place, and fewer only at the end of the file."""
    held = b""
    for _, part in unpacked(remote, file, [Span(place, whole(file).end)], 1):
        held += part
        if len(held) >= count:
            break
    return held[:count]


def unpacked(remote: Remote, file: Range, spans: Sequence[Span], piece: int = PIECE_BYTES) -> Iterator[tuple[int, bytes]]:
    """The bytes of the spans in pieces, each one with the place of its span in the list. A piece can end inside of a record. A
    small `piece` is for the head of a file, whose end only its content tells. A span that starts or ends outside of the blocks is refused,
    because its records would look absent."""
    size, done, planned, batch = file[1] - file[0], 0, 0, _FIRST_BATCH_BYTES
    # Only the last block of a span tells its own size, thus the range has the largest one.
    ranges = [(start >> 16, min(size, (end >> 16) + _BLOCK)) for start, end in spans]
    if any(not 0 <= start <= end <= size << 16 for start, end in spans):
        raise ReadError("unsupported", "layout")
    for at, (start, end) in enumerate(spans):
        block, out = start >> 16, bytearray()
        last = block
        while block << 16 < end and block < size:
            # A block over the edge of a batch comes whole in the next one.
            if min(block + _BLOCK, ranges[at][1]) > planned:
                planned = _plan(remote, file[0], [(block, ranges[at][1]), *ranges[at + 1 :]], batch)
                batch = min(4 * batch, _BATCH_BYTES)
            data, length = _block(remote, file[0] + block, file[1])
            first = start & 0xFFFF if block == start >> 16 else 0
            most = end & 0xFFFF if block == end >> 16 else len(data)
            if max(first, most) > len(data):
                raise ReadError("unsupported", "layout")
            out += data[first:most]
            last, block = block, block + length
            if (done := done + len(data)) > UNPACKED_BYTES:
                raise ReadError("too-large", "address_space", needed=done)
            if len(out) >= piece:
                yield at, bytes(out)
                out = bytearray()
        if end >> 16 not in (last, block):
            raise ReadError("unsupported", "layout")
        yield at, bytes(out)


def _plan(remote: Remote, first: int, ranges: Sequence[Range], left: int) -> int:
    """Bring the next packed bytes, those of many short spans at the same time. Gives the end of what is here."""
    taken: list[Range] = []
    for start, end in ranges:
        if left <= 0:
            break
        end = min(end, start + left)
        taken.append((first + start, first + end))
        left -= end - start
    remote.plan(taken)
    return taken[-1][1] - first


def _block(remote: Remote, start: int, last: int) -> tuple[bytes, int]:
    """The content of the block at this place, and the length of the block in the file."""
    remote.seek(start)
    head = remote.read(_HEAD)
    if len(head) < _HEAD or not head.startswith(_MAGIC):
        raise ReadError("unsupported", "layout")
    [extra] = struct.unpack_from("<H", head, 10)
    length = _length_of(remote.read(extra))
    packed = length - _HEAD - extra - _TAIL
    if packed < 0 or start + length > last:
        raise ReadError("unsupported", "layout")
    body = remote.read(packed + _TAIL)
    unpacker = zlib.decompressobj(wbits=-15)
    data = unpacker.decompress(body[:packed], _BLOCK)
    check, count = struct.unpack_from("<II", body, packed)
    if len(data) != count or zlib.crc32(data) != check:
        raise ReadError("unsupported", "decode")
    return data, length


def _length_of(extra: bytes) -> int:
    at = 0
    while at + 6 <= len(extra):
        name, length, value = struct.unpack_from("<2sHH", extra, at)
        if name == b"BC" and length == 2:
            return int(value) + 1
        at += 4 + length
    raise ReadError("unsupported", "layout")


class _Bin(NamedTuple):
    # The place of the first record that touches the start of the bin, which only a CSI has.
    least: int
    # The place of its chunks in the index, and how many it has.
    at: int
    chunks: int


class Index:
    """An index of a sorted file. It has no place for a sequence with no record."""

    def __init__(self, remote: Remote, file: Range) -> None:
        if file[1] - file[0] > INDEX_BYTES:
            raise ReadError("too-large", "address_space", needed=file[1] - file[0])
        remote.plan([file])
        remote.seek(file[0])
        data = remote.read(file[1] - file[0])
        if is_bgzf(data[:16]):
            parts, taken = [], 0
            for _, part in unpacked(remote, file, [whole(file)]):
                parts.append(part)
                if (taken := taken + len(part)) > INDEX_BYTES:
                    raise ReadError("too-large", "address_space", needed=taken)
            data = b"".join(parts)
        self._data = data
        self._shift, self._levels, self._is_csi = _SHIFT, _LEVELS, data[:4] == b"CSI\1"
        self._references: list[tuple[dict[int, _Bin], Sequence[int]]] = []
        # The names of the sequences, when the index has them. The file of an alignment has them itself.
        self.names: list[str] | None = None
        match data[:4]:
            case b"BAI\1":
                at = 4
            case b"TBI\1":
                self.names, at = self._table(8)
            case b"CSI\1":
                self._shift, self._levels, more = struct.unpack_from("<3i", data, 4)
                if not (0 < self._shift <= 32 and 0 <= self._levels <= 9 and self._shift + 3 * self._levels <= 48 and more >= 0):
                    raise ReadError("unsupported", "layout")
                if more >= 28:
                    self.names, _ = self._table(16)
                at = 16 + more
            case _:
                raise ReadError("unsupported", "layout")
        # The first sequence that nobody read yet. A TBI has the count before its table.
        self._first = at if data[:4] == b"TBI\1" else at + 4
        [self.count] = struct.unpack_from("<i", data, 4 if data[:4] == b"TBI\1" else at)
        # A wrong count would hide sequences, and their places would look empty.
        if self.count < 0 or (self.names is not None and self.count != len(self.names)):
            raise ReadError("unsupported", "layout")

    def _table(self, at: int) -> tuple[list[str], int]:
        """The names of the sequences of a text, and the end of its table."""
        *_, length = struct.unpack_from("<7i", self._data, at)
        end = at + 28 + length
        if length < 0 or end > len(self._data):
            raise ReadError("unsupported", "layout")
        return [name.decode("latin-1") for name in self._data[at + 28 : end].split(b"\0")[:-1]], end

    def _reference(self, sequence: int) -> tuple[dict[int, _Bin], Sequence[int]]:
        """The bins of a sequence by their number, and the least place of each window of a BAI and a TBI."""
        data = self._data
        while len(self._references) <= sequence:
            at, found = self._first, dict[int, _Bin]()
            [bins] = struct.unpack_from("<i", data, at)
            at += 4
            for _ in range(bins):
                if self._is_csi:
                    number, least, chunks = struct.unpack_from("<IQi", data, at)
                    at += 16
                else:
                    (number, chunks), least = struct.unpack_from("<Ii", data, at), 0
                    at += 8
                if chunks < 0 or at + 16 * chunks > len(data):
                    raise ReadError("unsupported", "layout")
                found[number] = _Bin(least, at, chunks)
                at += 16 * chunks
            windows: tuple[int, ...] = ()
            if not self._is_csi:
                [count] = struct.unpack_from("<i", data, at)
                windows = struct.unpack_from(f"<{count}Q", data, at + 4)
                at += 4 + 8 * count
            self._references.append((found, windows))
            self._first = at
        return self._references[sequence]

    def _chunks(self, one: _Bin) -> list[Span]:
        places = struct.unpack_from(f"<{2 * one.chunks}Q", self._data, one.at)
        spans = [Span(start, end) for start, end in zip(places[::2], places[1::2], strict=True)]
        # A chunk with no byte would hide its records.
        if any(start >= end for start, end in spans):
            raise ReadError("unsupported", "layout")
        return spans

    def end(self) -> int | None:
        """The place after the last record that has a place on a sequence. None: the index has no record."""
        # The bins after the smallest ones hold counts, and no places.
        counts = _above(self._levels + 1)
        for sequence in reversed(range(self.count)):
            bins, _ = self._reference(sequence)
            ends = [chunk.end for number, one in bins.items() if number < counts for chunk in self._chunks(one)]
            if ends:
                return max(ends)
        return None

    def spans(self, sequence: int, first: int, end: int) -> list[Span]:
        """The spans with each record that touches the bases from `first` up to and without `end`, from 0."""
        if not 0 <= sequence < self.count:
            return []
        bins, windows = self._reference(sequence)
        ranges = [
            (above + (first >> shift), above + (end - 1 >> shift))
            for level in range(self._levels + 1)
            for above, shift in [(_above(level), self._shift + 3 * (self._levels - level))]
        ]
        if windows:
            # No record that touches the window is before this place.
            least = windows[min(first >> self._shift, len(windows) - 1)]
        else:
            least = next((bins[low].least for low, _ in reversed(ranges) if low in bins), 0)
        most = self._most(bins, end)
        found = []
        for number, one in bins.items():
            if any(low <= number <= high for low, high in ranges):
                found += [Span(start, min(stop, most)) for start, stop in self._chunks(one) if stop > least and start < most]
        return joined(found)

    def _most(self, bins: dict[int, _Bin], end: int) -> int:
        """The place of the first record that starts in a window after the end. In a sorted file, no record of the place is after it."""
        number = _above(self._levels) + (end - 1 >> self._shift) + 1
        last = _above(self._levels + 1)
        while 0 < number < last:
            # The first bin of eight starts where the one above it starts.
            while number % 8 == 1:
                number = (number - 1) // 8
            if number and number in bins and bins[number].chunks:
                return self._chunks(bins[number])[0].start
            if not number:
                break
            number += 1
        return 1 << 64


def _above(level: int) -> int:
    """The count of the bins of all larger levels."""
    return int(((1 << 3 * level) - 1) // 7)


def joined(spans: Sequence[Span]) -> list[Span]:
    """The spans in their order, with no record two times. Two that touch or share a block are one."""
    out: list[Span] = []
    for one in sorted(spans):
        if out and one.start >> 16 <= out[-1].end >> 16:
            out[-1] = Span(out[-1].start, max(out[-1].end, one.end))
        else:
            out.append(one)
    return out
