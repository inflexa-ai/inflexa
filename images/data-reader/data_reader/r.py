"""The stream that R writes with `saveRDS` and `save`.

The reader walks the stream one time and keeps the kind, the place, and the length of each part. It makes no value before a read asks for
one. Each length, count, and reference of the stream goes through `Stream` or `_bounded` before it moves a position or takes memory.
"""

import bz2
import lzma
import struct
import zlib
from collections.abc import Callable, Iterator, Set
from dataclasses import dataclass
from typing import Protocol

import numpy as np

from data_reader.errors import ReadError
from data_reader.hdf5 import Array
from data_reader.limits import KEPT_BYTES, MIB, R_DEPTH, R_PARTS, UNPACKED_BYTES
from data_reader.remote import BLOCK, Remote

_FETCHED = 32 * MIB
_PIECE = 8 * MIB
_XZ_MEMORY = 128 * MIB
# An array of numbers of this size takes no memory in a read that does not need it.
_LARGE = MIB

SYMBOL, PAIRS, CLOSURE, ENVIRONMENT, PROMISE, CALL, SPECIAL, BUILTIN, CHAR, LOGICAL = 1, 2, 3, 4, 5, 6, 7, 8, 9, 10
INTEGER, REAL, COMPLEX, TEXT, DOTS, LIST, EXPRESSION, BYTECODE, POINTER, WEAK, RAW, OBJECT = 13, 14, 15, 16, 17, 19, 20, 21, 22, 23, 24, 25
_COMPACT, _CALL_WITH_ATTRIBUTES, _PAIRS_WITH_ATTRIBUTES = 238, 240, 239
_SHARED_USE, _SHARED = 243, 244
_PERSISTENT, _PACKAGE, _NAMESPACE = 247, 248, 249
NOTHING, _REFERENCE = 254, 255
# The empty environments, the missing argument, and the other marks that have no content.
_MARKS = (241, 242, 250, 251, 252, 253, NOTHING)
_LINKED = (PAIRS, CLOSURE, PROMISE, CALL, DOTS, _PAIRS_WITH_ATTRIBUTES, _CALL_WITH_ATTRIBUTES)
_WIDTHS = {LOGICAL: 4, INTEGER: 4, REAL: 8, COMPLEX: 16, RAW: 1}

_HAS_ATTRIBUTES, _HAS_TAG = 1 << 9, 1 << 10
_LATIN_1 = 1 << 14
_MISSING = -(1 << 31)

_int = struct.Struct(">i").unpack_from


@dataclass(slots=True)
class Part:
    kind: int
    at: int = 0
    count: int = 0
    attributes: "dict[str, Part] | None" = None
    # The parts of a list, or the values of linked pairs with their names in `names`.
    items: "list[Part] | None" = None
    names: list[str] | None = None
    # A sequence that R stores as its first number and its step.
    sequence: tuple[float, float] | None = None
    dropped: bool = False


def unsupported() -> ReadError:
    return ReadError("unsupported", "layout")


def _bounded(count: int, bound: int) -> int:
    if count < 0:
        raise unsupported()
    if count > bound:
        raise ReadError("too-large", "address_space")
    return count


class _Unpacker(Protocol):
    """What `bz2` and `lzma` share."""

    @property
    def eof(self) -> bool: ...
    @property
    def needs_input(self) -> bool: ...
    @property
    def unused_data(self) -> bytes: ...

    def decompress(self, data: bytes, max_length: int = -1) -> bytes: ...


class _Gzip:
    def __init__(self) -> None:
        self._inner = zlib.decompressobj(31)

    @property
    def eof(self) -> bool:
        return self._inner.eof

    @property
    def needs_input(self) -> bool:
        return not self._inner.unconsumed_tail

    @property
    def unused_data(self) -> bytes:
        return self._inner.unused_data

    def decompress(self, data: bytes, max_length: int = -1) -> bytes:
        return self._inner.decompress(self._inner.unconsumed_tail + data, max_length)


_FORMS: tuple[tuple[bytes, Callable[[], _Unpacker]], ...] = (
    (b"\x1f\x8b", _Gzip),
    (b"BZh", bz2.BZ2Decompressor),
    (b"\xfd7zXZ\0", lambda: lzma.LZMADecompressor(lzma.FORMAT_XZ, memlimit=_XZ_MEMORY)),
)
_PLAIN = (b"X\n", b"RDX2\n", b"RDX3\n", b"A\n", b"RDA2\n", b"RDA3\n")
_ZSTD = b"\x28\xb5\x2f\xfd"


def is_r(start: bytes) -> bool:
    return start.startswith((*(magic for magic, _ in _FORMS), *_PLAIN, _ZSTD))


def _fetched(remote: Remote) -> Iterator[bytes]:
    for at in range(0, remote.size, _FETCHED):
        end = min(at + _FETCHED, remote.size)
        # The first block is already here, because it says what the file is.
        remote.plan([(max(at, BLOCK), end)] if end > BLOCK else [])
        for start in range(at, end, _PIECE):
            remote.seek(start)
            yield remote.read(min(_PIECE, end - start))


def _pieces(remote: Remote) -> Iterator[bytes]:
    """The unpacked stream. No call of a decompressor makes more than one piece."""
    remote.seek(0)
    start = remote.read(6)
    if start.startswith(_ZSTD):
        raise ReadError("unsupported", "compression")
    form = next((make for magic, make in _FORMS if start.startswith(magic)), None)
    if form is None:
        yield from _fetched(remote)
        return
    unpacker = form()
    for data in _fetched(remote):
        while True:
            if unpacker.eof:
                data = unpacker.unused_data + data
                if not data:
                    break
                unpacker = form()
            if piece := unpacker.decompress(data, _PIECE):
                yield piece
            data = b""
            if unpacker.needs_input and not unpacker.eof:
                break
    if not unpacker.eof:
        raise unsupported()


class Stream:
    """The unpacked bytes from the start, without the ones that were dropped."""

    def __init__(self, pieces: Iterator[bytes]) -> None:
        self.data = bytearray()
        self.at = 0
        self._pieces = pieces
        self._left = UNPACKED_BYTES

    def _next(self) -> bytes:
        piece = next(self._pieces, b"")
        if not piece:
            raise unsupported()
        self._left -= len(piece)
        if self._left < 0:
            raise ReadError("too-large", "address_space")
        return piece

    def need(self, count: int) -> None:
        """Have this many bytes after the position. They must be in the file: a length alone takes no memory."""
        end = self.at + count
        if end > KEPT_BYTES or end - len(self.data) > self._left:
            raise ReadError("too-large", "address_space")
        while len(self.data) < end:
            self.data += self._next()

    def skip(self, count: int) -> int:
        """Go over the bytes and keep them. The place of the first one."""
        self.need(count)
        self.at += count
        return self.at - count

    def drop(self, count: int) -> None:
        """Go over the bytes and give their memory back."""
        here = len(self.data) - self.at
        if count - here > self._left:
            raise ReadError("too-large", "address_space")
        del self.data[self.at : self.at + count]
        count -= here
        while count > 0:
            piece = self._next()
            self.data += piece[count:]
            count -= len(piece)

    def integer(self) -> int:
        value: int = _int(self.data, self.skip(4))[0]
        return value

    def end(self) -> None:
        if len(self.data) > self.at or next(self._pieces, b""):
            raise unsupported()


class RFile:
    """The parts of a file of R. `without` names the slots of objects whose large arrays of numbers a read does not need."""

    def __init__(self, remote: Remote, without: Set[str] = frozenset()) -> None:
        self._stream = Stream(_pieces(remote))
        self._without = without
        self._unneeded = 0
        self._parts = 0
        self._references: list[Part] = []
        self.many = self._head()
        self.top = self._part(0)
        self._stream.end()

    def _head(self) -> bool:
        """Read the head. True: `save` wrote the file, thus its objects have names."""
        stream = self._stream
        stream.need(7)
        many = bytes(stream.data[:5]) in (b"RDX2\n", b"RDX3\n")
        if many:
            stream.skip(5)
        if bytes(stream.data[stream.at : stream.at + 2]) != b"X\n":
            raise unsupported()
        stream.skip(2)
        version = stream.integer()
        stream.skip(8)
        if version not in (2, 3):
            raise unsupported()
        if version == 3:
            stream.skip(_bounded(stream.integer(), 64))
        return many

    def _new(self, kind: int, at: int = 0, count: int = 0, items: list[Part] | None = None) -> Part:
        self._parts += 1
        if self._parts > R_PARTS:
            raise ReadError("too-large", "address_space")
        return Part(kind, at, count, items=items)

    def _length(self) -> int:
        length = self._stream.integer()
        if length == -1:
            high, low = self._stream.integer(), self._stream.integer()
            length = (high << 32) + (low & 0xFFFFFFFF)
        return _bounded(length, UNPACKED_BYTES)

    def _part(self, depth: int) -> Part:
        return self._of(self._stream.integer(), depth)

    def _of(self, flags: int, depth: int) -> Part:
        if depth > R_DEPTH:
            raise ReadError("too-large", "address_space")
        kind = flags & 255
        if kind in _MARKS:
            return self._new(kind)
        if kind == _REFERENCE:
            place = (flags >> 8 or self._stream.integer()) - 1
            if not 0 <= place < len(self._references):
                raise unsupported()
            return self._references[place]
        if kind in _LINKED:
            return self._linked(flags, depth)
        if kind == SYMBOL:
            at = self._stream.at
            if self._stream.integer() & 255 != CHAR:
                raise unsupported()
            self._stream.skip(max(0, _bounded(self._stream.integer() + 1, UNPACKED_BYTES) - 1))
            return self._referred(self._new(SYMBOL, at, 1))
        if kind == ENVIRONMENT:
            environment = self._referred(self._new(ENVIRONMENT))
            self._stream.integer()
            environment.items = [self._part(depth + 1) for _ in range(4)]
            return environment
        if kind in (_PERSISTENT, _PACKAGE, _NAMESPACE):
            self._stream.integer()
            self._texts(self._length())
            return self._referred(self._new(kind))
        if kind == _COMPACT:
            return self._compact(depth)
        part = self._plain(kind, depth)
        if flags & _HAS_ATTRIBUTES:
            part.attributes = self._attributes(depth + 1, part.kind == OBJECT)
        return part

    def _plain(self, kind: int, depth: int) -> Part:
        stream = self._stream
        if kind in _WIDTHS:
            count = self._length()
            size = count * _WIDTHS[kind]
            part = self._new(kind, stream.at, count)
            if self._unneeded and size >= _LARGE:
                stream.drop(size)
                part.dropped = True
            else:
                stream.skip(size)
            return part
        if kind == TEXT:
            count = self._length()
            part = self._new(TEXT, stream.at, count)
            self._texts(count)
            return part
        if kind in (LIST, EXPRESSION):
            count = _bounded(self._length(), R_PARTS)
            return self._new(kind, stream.at, count, [self._part(depth + 1) for _ in range(count)])
        if kind == OBJECT:
            return self._new(OBJECT)
        if kind == CHAR:
            at = stream.at
            stream.skip(max(0, _bounded(stream.integer() + 1, UNPACKED_BYTES) - 1))
            return self._new(CHAR, at)
        if kind in (SPECIAL, BUILTIN):
            stream.skip(self._length())
            return self._new(kind)
        if kind == BYTECODE:
            _bounded(stream.integer(), R_PARTS)
            self._bytecode(depth + 1)
            return self._new(BYTECODE)
        if kind == POINTER:
            pointer = self._referred(self._new(POINTER))
            pointer.items = [self._part(depth + 1), self._part(depth + 1)]
            return pointer
        if kind == WEAK:
            return self._referred(self._new(WEAK))
        raise unsupported()

    def _referred(self, part: Part) -> Part:
        self._references.append(part)
        return part

    def _linked(self, flags: int, depth: int) -> Part:
        """Pairs that each name the next one. Their count has no depth, thus this is a loop."""
        whole = self._new(flags & 255, items=[])
        whole.names = []
        assert whole.items is not None  # noqa: S101 - made one line before
        while flags & 255 in _LINKED:
            if flags & _HAS_ATTRIBUTES or flags & 255 in (_CALL_WITH_ATTRIBUTES, _PAIRS_WITH_ATTRIBUTES):
                attributes = self._attributes(depth + 1, False)
                whole.attributes = whole.attributes or attributes
            tag = self._part(depth + 1) if flags & _HAS_TAG else None
            whole.names.append(self._name(tag))
            whole.items.append(self._part(depth + 1))
            flags = self._stream.integer()
        if flags & 255 != NOTHING:
            whole.names.append("")
            whole.items.append(self._of(flags, depth + 1))
        return whole

    def _attributes(self, depth: int, slots: bool) -> dict[str, Part]:
        """The attributes of a part. The name of a slot comes before its value, thus a read can go without the numbers in it."""
        found: dict[str, Part] = {}
        flags = self._stream.integer()
        while flags & 255 == PAIRS and flags & _HAS_TAG:
            name = self._name(self._part(depth))
            unneeded = slots and name in self._without
            self._unneeded += unneeded
            found[name] = self._part(depth)
            self._unneeded -= unneeded
            flags = self._stream.integer()
        if flags & 255 != NOTHING:
            raise unsupported()
        return found

    def _name(self, tag: Part | None) -> str:
        return self._text(tag.at)[0] or "" if tag and tag.kind == SYMBOL else ""

    def _bytecode(self, depth: int) -> None:
        """Go over the compiled form of a function. Nothing of it is kept."""
        if depth > R_DEPTH:
            raise ReadError("too-large", "address_space")
        if self._part(depth).kind != INTEGER:
            raise unsupported()
        for _ in range(_bounded(self._stream.integer(), R_PARTS)):
            kind = self._stream.integer()
            if kind == BYTECODE:
                self._bytecode(depth + 1)
            elif kind in (CALL, PAIRS, _SHARED, _SHARED_USE, _CALL_WITH_ATTRIBUTES, _PAIRS_WITH_ATTRIBUTES):
                self._call(kind, depth + 1)
            else:
                self._part(depth + 1)

    def _call(self, kind: int, depth: int) -> None:
        if depth > R_DEPTH:
            raise ReadError("too-large", "address_space")
        while True:
            self._new(kind)
            if kind == _SHARED_USE:
                self._stream.integer()
                return
            if kind == _SHARED:
                self._stream.integer()
                kind = self._stream.integer()
            if kind not in (CALL, PAIRS, _CALL_WITH_ATTRIBUTES, _PAIRS_WITH_ATTRIBUTES):
                self._part(depth)
                return
            if kind in (_CALL_WITH_ATTRIBUTES, _PAIRS_WITH_ATTRIBUTES):
                self._part(depth)
            self._part(depth)
            self._call(self._stream.integer(), depth + 1)
            kind = self._stream.integer()

    def _compact(self, depth: int) -> Part:
        """A vector in a form of its own: its class, its state, and its attributes."""
        about, state, attributes = self._part(depth + 1), self._part(depth + 1), self._part(depth + 1)
        name = self._name(about.items[0]) if about.items else ""
        if name.startswith("wrap_") and state.kind == LIST and state.items:
            inner = state.items[0]
            part = self._new(inner.kind, inner.at, inner.count, inner.items)
            part.sequence, part.dropped = inner.sequence, inner.dropped
        elif name in ("compact_intseq", "compact_realseq") and state.kind == REAL and state.count == 3 and not state.dropped:
            count, first, step = (float(number) for number in self.numbers(state))
            if not (count.is_integer() and step in (1, -1) and first.is_integer()):
                raise unsupported()
            integers = name == "compact_intseq"
            part = self._new(INTEGER if integers else REAL, count=_bounded(int(count), KEPT_BYTES // 8))
            part.sequence = (first, step)
            if integers and max(abs(first), abs(first + step * (count - 1))) >= 1 << 31:
                raise unsupported()
        elif name == "deferred_string" and state.items and state.items[0].kind == INTEGER:
            # The texts of these integers. R makes them only when something asks for them.
            source = state.items[0]
            part = self._new(TEXT, count=source.count, items=[source])
        else:
            raise unsupported()
        if attributes.kind == PAIRS and attributes.items and attributes.names:
            part.attributes = dict(zip(attributes.names, attributes.items, strict=True))
        return part

    def _texts(self, count: int) -> None:
        """Go over texts. The length of each one is only in front of it."""
        stream = self._stream
        if 8 * count > UNPACKED_BYTES:
            raise ReadError("too-large", "address_space")
        data, at = stream.data, stream.at
        end = len(data)
        for _ in range(count):
            if at + 8 > end:
                stream.at = at
                stream.need(8)
                end = len(data)
            size = _int(data, at + 4)[0]
            if data[at + 3] != CHAR or size < -1:
                raise unsupported()
            at += 8 + max(0, size)
            if at > end:
                stream.at = at
                stream.need(0)
                end = len(data)
        stream.at = at

    def _text(self, at: int) -> tuple[str | None, int]:
        """The text at a place, and the place after it."""
        data = self._stream.data
        flags, size = _int(data, at)[0], _int(data, at + 4)[0]
        if size < 0:
            return None, at + 8
        return data[at + 8 : at + 8 + size].decode("cp1252" if flags & _LATIN_1 else "utf-8", "replace"), at + 8 + size

    def texts(self, part: Part) -> list[str | None]:
        if part.kind != TEXT:
            raise unsupported()
        if part.items:
            return [None if number == _MISSING else str(number) for number in self.numbers(part.items[0]).tolist()]
        out, at = [], part.at
        for _ in range(part.count):
            text, at = self._text(at)
            out.append(text)
        return out

    def numbers(self, part: Part) -> Array:
        """The numbers of a vector. A missing integer or logical value is the smallest i4, as R stores it."""
        if part.kind not in (LOGICAL, INTEGER, REAL):
            raise unsupported()
        if part.dropped:
            raise ReadError("too-large", "address_space")
        kind = "f8" if part.kind == REAL else "i4"
        if part.sequence:
            first, step = part.sequence
            return (first + step * np.arange(part.count, dtype="f8")).astype(kind)
        return np.frombuffer(self._stream.data, f">{kind}", part.count, part.at).astype(kind)
