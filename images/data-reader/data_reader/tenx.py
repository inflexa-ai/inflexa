"""The matrix of 10x: the map that the reader makes for it, and its form as a folder with three text files."""

import warnings
import zlib
from collections.abc import Callable, Iterator, Sequence
from functools import cache

import numpy as np

from data_reader import table
from data_reader.cells import Column, Index, Part, Study
from data_reader.errors import ReadError
from data_reader.hdf5 import Array, within
from data_reader.limits import KIB, MIB, UNPACKED_BYTES
from data_reader.matrix import Places, Totals, no_totals
from data_reader.remote import Range, Remote

FORMAT = "10x-folder"
_GENES = "Gene Expression"
_GZIP = b"\x1f\x8b"
_PIECE_BYTES = 4 * MIB
_TABLE_BYTES = 192 * MIB
# No line with three numbers is longer.
_LINE_BYTES = 1 * KIB
_HEAD = "%%matrixmarket matrix coordinate"
_FORMS = ("integer general", "real general")


def add_map(part: Part, types: Sequence[str] | None, totals_of: Callable[[Array], Totals]) -> None:
    """Give the cells the map of their counts against their genes. `types` has the type of each feature."""
    genes = np.array([kind == _GENES for kind in types], "?") if types is not None else np.ones(part.feature_count, "?")
    if len(genes) != part.feature_count:
        raise ReadError("unsupported", "layout")
    name = "Genes" if types is None or genes.any() else "Features"
    if not genes.any():
        genes[:] = True
    totals = cache(lambda: totals_of(genes))
    part.columns = {
        "Counts": Column(lambda: "values", lambda: totals().sums),
        name: Column(lambda: "values", lambda: totals().counts.astype("i4")),
    }
    title = f"Counts and {name.lower()}"
    part.maps, part.axes = {title: lambda: np.column_stack(totals())}, {title: ("Counts", name)}


def opened(remote: Remote, files: Sequence[tuple[str, Range]]) -> Study:
    remote.files = [start for _, (start, _) in files]
    [(_, place), *others] = files
    barcodes, features = _file(others, "barcodes.tsv"), _file(others, "features.tsv", "genes.tsv")
    matrix = TextMatrix(remote, place)
    about = [line.split("\t") for line in _lines(remote, features)]
    if len(about) != matrix.feature_count:
        raise ReadError("unsupported", "layout")
    ids = [fields[0] for fields in about]
    # A file with only the identifiers has no symbols, and a file from before Cell Ranger 3 has no types.
    symbols = [fields[1] for fields in about] if about and min(map(len, about)) > 1 else None
    types = [fields[2] for fields in about] if about and min(map(len, about)) > 2 else None

    if _count(remote, barcodes) != matrix.cells:
        raise ReadError("unsupported", "layout")
    part = Part(
        count=matrix.cells,
        index=Index("barcodes", lambda: [line.split("\t")[0] for line in _lines(remote, barcodes)]),
        features=lambda: table.names(ids, symbols, []),
        feature_count=matrix.feature_count,
        matrix=matrix,
    )
    add_map(part, types, matrix.totals)
    return Study(FORMAT, part.count, [part])


class TextMatrix:
    """A text with one line for each number: the feature, the cell, and the number. It has no index, thus each read goes through it."""

    layout = "by_cell"

    def __init__(self, remote: Remote, place: Range) -> None:
        self._remote, self._place = remote, place
        _, self.feature_count, self.cells, self._stored = self._head()
        # Each read needs a number for each cell.
        no_totals(self.cells)

    def needed(self, rows: Array, places: Sequence[int]) -> float:
        return 0  # The parts of a feature would each read the whole text.

    def features(self, places: Sequence[int], rows: Array) -> Array:
        found = np.zeros((len(places), self.cells))
        for features, cells, numbers in self._numbers():
            for found_of, at in zip(found, places, strict=True):
                mine = features == at
                np.add.at(found_of, cells[mine], numbers[mine])
        out: Array = found[:, rows].astype("f4")
        return out

    def totals(self, held: Array) -> Totals:
        found = no_totals(self.cells)
        for features, cells, numbers in self._numbers():
            mine = held[features]
            found.add(cells[mine], numbers[mine])
        return found

    def _head(self) -> tuple[int, int, int, int]:
        """The bytes of the head, and the counts of the features, the cells, and the stored numbers."""
        head = next(_unpacked(self._remote, self._place), b"")
        at = 0
        for line in head.splitlines(keepends=True):
            at += len(line)
            text = line.decode("latin-1").strip()
            if at == len(line):
                form = " ".join(text.lower().split())
                if not form.startswith(_HEAD) or form.removeprefix(_HEAD).strip() not in _FORMS:
                    raise ReadError("unsupported", "layout")
            elif text and not text.startswith("%"):
                features, cells, stored = (int(size) for size in text.split())
                if min(features, cells, stored) < 0 or max(features, cells) > 1 << 31:
                    break
                return at, features, cells, stored
        raise ReadError("unsupported", "layout")

    def _numbers(self) -> Iterator[tuple[Array, Array, Array]]:
        """The numbers in pieces. The count of all of them must be the one of the head, thus no cell loses a number."""
        start, *_ = self._head()
        rest, count, places = b"", 0, Places(self.feature_count)
        for piece in _unpacked(self._remote, self._place):
            text, start = rest + piece[start:], 0
            end = text.rfind(b"\n") + 1
            rest = text[end:]
            if len(rest) > _LINE_BYTES:
                raise ReadError("unsupported", "layout")
            if end:
                features, cells, numbers = self._parsed(text[:end])
                places.add(cells, features)
                yield features, cells, numbers
                count += len(numbers)
        if rest.strip():
            features, cells, numbers = self._parsed(rest + b"\n")
            places.add(cells, features)
            yield features, cells, numbers
            count += len(numbers)
        if count != self._stored:
            raise ReadError("unsupported", "layout")

    def _parsed(self, text: bytes) -> tuple[Array, Array, Array]:
        with warnings.catch_warnings():
            # numpy only warns when the text has something that is no number.
            warnings.simplefilter("error")
            values = np.fromstring(text, sep=" ")
        letters = np.frombuffer(text, "u1")
        is_space = letters <= 32
        words = np.flatnonzero(~is_space & np.concatenate([[True], is_space[:-1]]))
        in_lines = np.diff(np.searchsorted(words, np.flatnonzero(letters == 10)), prepend=0)
        if len(values) != len(words) or (in_lines != 3).any():
            raise ReadError("unsupported", "layout")
        features, cells, numbers = values.reshape(-1, 3).T
        if (features % 1).any() or (cells % 1).any():
            raise ReadError("unsupported", "layout")
        return within(features, 1, self.feature_count) - 1, within(cells, 1, self.cells) - 1, numbers


def _file(files: Sequence[tuple[str, Range]], *names: str) -> Range:
    """The one file with one of these names. More text can stand in front of the name."""
    found = [place for path, place in files if path.casefold().removesuffix(".gz").endswith(names)]
    if len(found) != 1:
        raise ReadError("unsupported", "layout")
    return found[0]


def _lines(remote: Remote, place: Range) -> list[str]:
    text = bytearray()
    for piece in _unpacked(remote, place):
        text += piece
        if len(text) > _TABLE_BYTES:
            raise ReadError("too-large", "address_space", needed=len(text))
    # Some characters of Unicode also end a line for `splitlines`.
    return [line.removesuffix("\r") for line in text.decode("utf-8", "replace").removesuffix("\n").split("\n")] if text else []


def _count(remote: Remote, place: Range) -> int:
    """The count of `_lines`, with no text in memory. A matrix with all droplets has millions of barcodes."""
    count, last = 0, b"\n"
    for piece in _unpacked(remote, place):
        count, last = count + piece.count(b"\n"), piece[-1:]
    return count + (last != b"\n")


def _unpacked(remote: Remote, place: Range) -> Iterator[bytes]:
    """A file in pieces, out of gzip when it is in gzip. A file can have more than one block of gzip."""
    start, end = place
    remote.seek(start)
    is_packed = remote.read(min(2, end - start)) == _GZIP
    done, unpacker = 0, zlib.decompressobj(wbits=31)
    while start < end:
        remote.seek(start)
        piece = remote.read(min(_PIECE_BYTES, end - start))
        start += len(piece)
        if not is_packed:
            yield piece
            continue
        while piece:
            if unpacker.eof:
                unpacker = zlib.decompressobj(wbits=31)
            out = unpacker.decompress(piece, _PIECE_BYTES)
            piece = unpacker.unconsumed_tail or unpacker.unused_data
            if (done := done + len(out)) > UNPACKED_BYTES:
                raise ReadError("too-large", "address_space", needed=done)
            if out:
                yield out
    if is_packed and not unpacker.eof:
        raise ReadError("unsupported", "layout")
