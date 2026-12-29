"""A list of spectra in the text format of Mascot (MGF). It has no index, thus each read goes through the whole file one time."""

import re
from collections.abc import Iterator
from typing import NamedTuple

import numpy as np

from data_reader.errors import ReadError
from data_reader.limits import MIB
from data_reader.remote import Remote
from data_reader.spectra import Points, Scan

FORMAT = "mgf"
_HEAD_BYTES, _PIECE_BYTES = 256 << 10, 4 * MIB
_FIRST = re.compile(rb"^[ \t]*BEGIN IONS[ \t]*\r?$", re.MULTILINE)
_EDGE = re.compile(rb"^[ \t]*(BEGIN|END) IONS[ \t]*\r?\n?$", re.MULTILINE)
# Each point and each scan is an object of Python while the text is read, and takes many times its text.
_SPECTRUM_BYTES, _MOST_SCANS = 8 * MIB, 1_000_000
_COMMENTS = b"#;!/"
_NUMBER = re.compile(rb"[0-9]+(\.[0-9]*)?([eE][+-]?[0-9]+)?")
# A list of fragments has no other level, when the file does not tell it.
_LEVEL = 2


class _Spectrum(NamedTuple):
    mz: list[float]
    intensity: list[float]
    names: dict[bytes, bytes]


def is_mgf(remote: Remote) -> bool:
    """Whether the text starts a spectrum near its start. Comments and settings can come before the first one."""
    remote.seek(0)
    head = remote.read(_HEAD_BYTES)
    remote.seek(0)
    return b"\0" not in head and _FIRST.search(head) is not None


class SpectrumList:
    format = FORMAT

    def __init__(self, remote: Remote) -> None:
        self._remote = remote
        self._places: list[tuple[int, int]] = []
        self._scans: list[Scan] = []
        for start, text in _blocks(remote):
            if len(self._scans) == _MOST_SCANS or len(text) > _SPECTRUM_BYTES:
                raise ReadError("too-large", "address_space")
            spectrum = _spectrum(text)
            self._scans.append(_scan(spectrum, len(self._scans)))
            self._places.append((start, len(text)))
        self.count = len(self._scans)

    def scans(self, first: int, count: int, level: int | None = None) -> list[Scan]:
        return [scan for scan in self._scans if level in (None, scan.level)][first : first + count]

    def points(self, at: int, as_peaks: bool = False) -> Points:
        start, size = self._places[at]
        self._remote.seek(start)
        spectrum = _spectrum(self._remote.read(size))
        mz, intensity = np.array(spectrum.mz, "f8"), np.array(spectrum.intensity, "f8")
        order = np.argsort(mz, kind="stable")
        return Points(mz[order], intensity[order], False)


def _blocks(remote: Remote) -> Iterator[tuple[int, bytes]]:
    """The place and the text of each spectrum, between its first and its last line."""
    remote.seek(0)
    held, base, inside = b"", 0, False
    while piece := remote.read(_PIECE_BYTES):
        held += piece
        # The last line can go on in the next piece.
        whole = len(held) if remote.tell() == remote.size else held.rfind(b"\n") + 1
        done = 0
        for edge in _EDGE.finditer(held, 0, whole):
            is_first = edge[1] == b"BEGIN"
            if is_first == inside:
                raise ReadError("unsupported", "layout")
            if not is_first:
                yield base + done, held[done : edge.start()]
            inside, done = is_first, edge.end()
        # Outside of a spectrum, no line has a point.
        done = done if inside else whole
        held, base = held[done:], base + done
        if len(held) > _SPECTRUM_BYTES:
            raise ReadError("too-large", "address_space", needed=len(held))
    if inside:
        raise ReadError("unsupported", "layout")


def _spectrum(text: bytes) -> _Spectrum:
    found = _Spectrum([], [], {})
    for line in text.splitlines():
        line = line.strip()
        if not line or line[0] in _COMMENTS:
            continue
        if b"0" <= line[:1] <= b"9" or line[:1] == b".":
            # The charge of a point can come third.
            mz, intensity, *_ = line.split()
            found.mz.append(float(mz))
            found.intensity.append(float(intensity))
        elif b"=" in line:
            name, _, value = line.partition(b"=")
            found.names.setdefault(name.strip().upper(), value.strip())
        else:
            raise ReadError("unsupported", "layout")
    return found


def _scan(spectrum: _Spectrum, at: int) -> Scan:
    def told(name: bytes) -> float | None:
        """The first number, because a value can also have a range, or an intensity after the m/z."""
        found = _NUMBER.match(spectrum.names.get(name, b""))
        return float(found[0]) if found else None

    number, level = told(b"SCANS"), told(b"MSLEVEL")
    return Scan(
        at + 1 if number is None else int(number),
        _LEVEL if level is None else int(level),
        told(b"RTINSECONDS"),
        sum(spectrum.intensity),
        max(spectrum.intensity, default=0),
        told(b"PEPMASS"),
        at,
        len(spectrum.mz),
    )
