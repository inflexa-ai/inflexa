"""The viewer of spectra: the scans of a run of a mass spectrometer, one spectrum, and one ion over the run."""

import codecs
import json
import re
from typing import IO, Any, NamedTuple, Protocol, cast
from xml.parsers import expat

import numpy as np
import openreadout

from data_reader.errors import ReadError
from data_reader.hdf5 import Array
from data_reader.limits import KIB, MIB, SCAN_PEAKS, SPECTRUM_POINTS
from data_reader.remote import Remote
from data_reader.report import Report
from data_reader.request import Read, Trace
from data_reader.wire import binary

# A signature, and then "Finnigan", the first maker of these instruments.
_THERMO = b"\x01\xa1" + "Finniga".encode("utf-16-le")
# The end of a whole file. Comments can come after it.
_END = re.compile(rb"</(?:indexedmzML|mzML|mzXML)>")
# The element that declares the count of the scans, and its attribute.
_COUNTS = {
    ("indexedmzML", "mzML", "run", "spectrumList"): "count",
    ("mzML", "run", "spectrumList"): "count",
    ("mzXML", "msRun"): "scanCount",
}
# The elements that hold the points of a scan. The terms of the first scan come before them.
_POINTS = {
    (*place, *inside)
    for place in _COUNTS
    for inside in [("scan", "peaks") if place[0] == "mzXML" else ("spectrum", "binaryDataArrayList", "binaryDataArray", "binary")]
}
_DEEPEST = max(map(len, _POINTS))
# How deep the elements can be. The formats use about 10 levels.
_LEVELS = 100
_WHITE = " \t\r\n"
_NUMBER = re.compile(r"\+?[0-9]{1,30}")
# The count and the first points must come in the first bytes of the file. The largest part before it is a list of samples.
_HEAD_BYTES, _PIECE_BYTES, _TAIL_BYTES = 4 * MIB, 64 * KIB, 1 * KIB
# Python loads a codec at its first use, and the locked process cannot. The parser of XML has the other usual ones itself.
codecs.lookup("windows-1252")
_MARK_OF_UTF_8 = b"\xef\xbb\xbf"
# The names of the library. The log line has the same ones.
_FORMATS = ("thermo-raw", "mzml", "mzxml")
# The library takes the format from the content, and this name only must not tell another one.
_NAME = "run"


class _Enough(Exception):
    """The parser came to the first points, and needs no more of the file."""


class Scan(NamedTuple):
    number: int
    level: int
    # The other ones can be missing.
    time: float | None
    total: float | None
    highest: float | None
    precursor: float | None
    at: int
    # The count that the file gives for the scan, when it gives one.
    points: int | None


def is_run(first: bytes) -> bool:
    """Whether the file can be a run. mzML and mzXML are XML, and only the library finds which XML it is."""
    return first.startswith(_THERMO) or first.removeprefix(_MARK_OF_UTF_8).lstrip().startswith(b"<")


def _is_whole(tail: bytes) -> bool:
    """Whether a file with this tail has its end: the last element closes, and only comments and white space follow."""
    return any(_only_comments(tail[end.end() :]) for end in _END.finditer(tail))


def _only_comments(rest: bytes) -> bool:
    rest = rest.lstrip()
    while rest.startswith(b"<!--"):
        _, closed, rest = rest.removeprefix(b"<!--").partition(b"-->")
        if not closed:
            return False
        rest = rest.lstrip()
    return not rest


class Points(NamedTuple):
    mz: Array
    intensity: Array
    is_profile: bool


class Run(Protocol):
    """The scans of a file."""

    format: str
    count: int

    def scans(self, first: int, count: int, level: int | None = None) -> list[Scan]:
        """Some scans in the order of the file, or some of the ones with this level."""

    def points(self, at: int, as_peaks: bool = False) -> Points:
        """The points of the scan at this place."""


class Spectra:
    def __init__(self, run: Run, report: Report) -> None:
        self._run = run
        report.format = run.format

    def answer(self, read: Read) -> bytes:
        match read.kind:
            case "facts":
                return json.dumps({"viewer": "spectra", "scans": self._run.count}).encode()
            case "scans":
                return self._scans(read)
            case "spectrum":
                return self._spectrum(read)
            case "ion":
                return self._ion(read)
            case "trace" if isinstance(read.about, Trace):
                return json.dumps(self._trace(read.about)).encode()
            case _:
                raise ReadError("not_found", "name")

    def _scans(self, read: Read) -> bytes:
        scans = self._run.scans(read.first, read.count) if read.first < self._run.count else []
        types = {"number": "f8", "level": "i1", "time": "f4", "total": "f4", "highest": "f4", "precursor": "f8"}
        # numpy makes NaN from None.
        arrays = {name: np.array([getattr(scan, name) for scan in scans], f"<{kind}") for name, kind in types.items()}
        return binary({"scans": self._run.count, "from": read.first, "count": len(scans)}, arrays)

    def _spectrum(self, read: Read) -> bytes:
        if read.scan >= self._run.count:
            raise ReadError("not_found", "name")
        points = self._run.points(read.scan)
        # Only the list tells how many points an empty spectrum must have, and in an mzML it takes the whole file.
        if not len(points.mz):
            _check_points(self._run.scans(read.scan, 1)[0], points)
        mz, intensity = _inside(points, read.mz)
        header = {"points": len(mz), "isProfile": points.is_profile}
        if len(mz) > (parts := min(read.limit, SPECTRUM_POINTS)):
            part = np.arange(len(mz)) * parts // len(mz)
            # The last point of each part is its highest one.
            order = np.lexsort((np.nan_to_num(intensity, nan=-np.inf, posinf=np.inf, neginf=-np.inf), part))
            shown = order[np.flatnonzero(np.diff(part[order], append=parts))]
            mz, intensity = mz[shown], intensity[shown]
        return binary({**header, "shown": len(mz)}, {"mz": mz.astype("<f8"), "intensity": intensity.astype("<f4")})

    def _ion(self, read: Read) -> bytes:
        scans = self._run.scans(0, SPECTRUM_POINTS + 1, read.level)
        if len(scans) > SPECTRUM_POINTS:
            raise ReadError("too-large", "answer_size")
        sums = []
        for scan in scans:
            points = self._run.points(scan.at, as_peaks=True)
            _check_points(scan, points)
            sums.append(_inside(points, read.mz)[1].sum(dtype="f8"))
        arrays = {
            "scan": np.array([scan.at for scan in scans], "<i4"),
            "time": np.array([scan.time for scan in scans], "<f4"),
            "intensity": np.array(sums, "<f4"),
        }
        return binary({}, arrays)

    def _trace(self, asked: Trace) -> dict[str, Any]:
        """The numbers of each range over the scans, and the ones of all peaks together, as `total`."""
        of_level = self._run.scans(0, SPECTRUM_POINTS + 1, asked.level)
        if len(of_level) > SPECTRUM_POINTS:
            raise ReadError("too-large", "answer_size")
        scans = [one for one in of_level if _is_within(one.time, asked.time) and _is_within(one.precursor, asked.precursor)]
        # The first column is the sum of all peaks.
        sums, is_profile = np.zeros((len(scans), 1 + len(asked.ranges))), False
        for at, scan in enumerate(scans):
            points = self._run.points(scan.at, as_peaks=True)
            _check_points(scan, points)
            is_profile |= points.is_profile
            sums[at] = [points.intensity.sum(dtype="f8"), *(_inside(points, edges)[1].sum(dtype="f8") for edges in asked.ranges)]
        times = np.array([scan.time for scan in scans], "f8")
        span = _span(times)
        # The last window has its end too.
        window = np.zeros(len(scans), "i8")
        if span and span[1] > span[0]:
            window = np.minimum((times - span[0]) / (span[1] - span[0]) * asked.windows, asked.windows - 1).astype("i8")
        edges = np.linspace(*span, asked.windows + 1) if span else None
        counts = np.bincount(window, minlength=asked.windows)
        traces = [_told(sums[:, at], times, window, counts, scans) for at in range(sums.shape[1])]
        loudest = scans[int(np.argmax(sums[:, 0]))] if scans else None
        for trace, (low, high) in zip(traces[1:], asked.ranges, strict=True):
            trace["beside"] = None if trace["scans"] or loudest is None else self._beside(loudest, low, high)
        every = _span(np.array([scan.time for scan in of_level], "f8"))
        return {
            "scans": len(scans),
            "levelScans": len(of_level),
            "levelTime": every,
            "isProfile": is_profile,
            "windows": [
                {"from": None if edges is None else edges[at], "to": None if edges is None else edges[at + 1], "scans": int(count)}
                for at, count in enumerate(counts)
            ],
            "total": traces[0],
            "ranges": traces[1:],
            "loudest": None if loudest is None else {**_named(loudest), "peaks": self._peaks(loudest)},
        }

    def _beside(self, scan: Scan, low: float, high: float) -> list[float] | None:
        """The highest peak near a range that has none: at most ten times its width away."""
        reach = 10 * max(high - low, 1e-6 * high)
        mz, intensity = _inside(self._run.points(scan.at, as_peaks=True), (low - reach, high + reach))
        return [float(mz[at]), float(intensity[at])] if len(mz) and intensity[at := int(np.argmax(intensity))] > 0 else None

    def _peaks(self, scan: Scan) -> list[list[float]]:
        """The highest peaks of a scan, in the order of their m/z."""
        mz, intensity, is_profile = self._run.points(scan.at, as_peaks=True)
        if is_profile and len(mz):
            # Only the tops of a line are peaks.
            beside = np.concatenate([[-np.inf], intensity, [-np.inf]])
            tops = (intensity > beside[:-2]) & (intensity >= beside[2:])
            mz, intensity = mz[tops], intensity[tops]
        highest = np.sort(np.argsort(-intensity, kind="stable")[:SCAN_PEAKS])
        return [[float(mz[at]), float(intensity[at])] for at in highest if intensity[at] > 0]


def _is_within(value: float | None, edges: tuple[float, float] | None) -> bool:
    return edges is None or (value is not None and edges[0] <= value <= edges[1])


def _span(times: Array) -> tuple[float, float] | None:
    return (float(times.min()), float(times.max())) if len(times) and np.isfinite(times).all() else None


def _named(scan: Scan) -> dict[str, Any]:
    return {"scan": scan.number, "time": scan.time}


def _told(sums: Array, times: Array, window: Array, counts: Array, scans: list[Scan]) -> dict[str, Any]:
    """The numbers of one trace. `area` and `half` need a time for each scan."""
    if not np.isfinite(sums).all():
        raise ReadError("unsupported", "layout")
    if not len(sums) or not sums.any():
        return {
            "scans": 0,
            "sum": 0.0,
            "highest": None,
            "area": None,
            "half": None,
            "windows": [0.0 if count else None for count in counts],
        }
    top = int(np.argmax(sums))
    is_timed = bool(np.isfinite(times).all() and (np.diff(times) >= 0).all())
    # The scans beside the highest one that still have half of its intensity.
    low = np.flatnonzero(sums < sums[top] / 2)
    first = low[low < top].max(initial=-1) + 1
    last = low[low > top].min(initial=len(sums)) - 1
    totals = np.bincount(window, sums, minlength=len(counts))
    return {
        "scans": int(np.count_nonzero(sums)),
        "sum": float(sums.sum()),
        "highest": {**_named(scans[top]), "intensity": float(sums[top])},
        "area": float(np.trapezoid(sums, times)) if is_timed else None,
        "half": [float(times[first]), float(times[last])] if is_timed else None,
        "windows": [float(total / count) if count else None for total, count in zip(totals, counts, strict=True)],
    }


class InstrumentRun:
    """A Thermo file, an mzML, or an mzXML. OpenReadout decodes it."""

    def __init__(self, remote: Remote) -> None:
        declared = None if remote.read(len(_THERMO)) == _THERMO else _checked(remote)
        remote.seek(0)
        # The library needs only `read`, `seek`, and `tell`.
        self._file = openreadout.open(cast(IO[bytes], remote), name=_NAME)
        if self._file.format not in _FORMATS:
            raise ReadError("unsupported", "layout")
        self.format = self._file.format
        self.count = self._counted()
        # With a broken index, the library would leave scans out.
        if not self.count or declared not in (None, self.count):
            raise ReadError("unsupported", "layout")

    def points(self, at: int, as_peaks: bool = False) -> Points:
        told = self._file.read_spectrum(at, centroid=True) if as_peaks else self._file.read_spectrum(at)
        return Points(told["mz"], told["intensity"], not told["centroided"])

    def scans(self, first: int, count: int, level: int | None = None) -> list[Scan]:
        listed: list[Scan] = self._listed({} if level is None else {"ms_level": level}, first, count)["scans"]
        return listed

    def _counted(self) -> int:
        """The count of the scans. The list of the scans has it too, but in an mzML and an mzXML it takes the whole file."""
        if self._file.format == "thermo-raw":
            return int(self._listed({}, 0, 0)["scan_count"])
        named = 0
        for entry in self._file.entries():
            details = entry.get("details") or {}
            if entry["kind"] == "run":
                return int(details["spectra"])
            # An mzXML has no such entry. It names its first scans, and then the count of all.
            if entry["kind"] == "spectrum" and "total" in details:
                return int(details["total"])
            named += entry["kind"] == "spectrum"
        return named

    def _listed(self, wanted: dict[str, int], first: int, count: int) -> dict[str, Any]:
        """The scans, each one as a small row. The public call makes a dictionary for each scan, which takes far more memory."""

        def row(told: dict[str, Any]) -> Any:
            if "scan_number" not in told:
                return told
            return Scan(
                told["scan_number"],
                told["ms_level"],
                told.get("rt_s"),
                told.get("total_ion_current"),
                told.get("base_peak_intensity"),
                told.get("precursor_mz"),
                told["index"],
                told.get("point_count"),
            )

        listed: dict[str, Any] = json.loads(self._file._n.scans_json(0, json.dumps(wanted), first, count), object_hook=row)
        return listed


def _checked(remote: Remote) -> int:
    """Refuse an mzML or an mzXML that the library opens with less than the whole run. Gives the count of scans that the file declares."""
    # In a file that is cut, the library gives the spectra before the cut as the whole run.
    remote.seek(max(0, remote.size - _TAIL_BYTES))
    if not _is_whole(remote.read(_TAIL_BYTES)):
        raise ReadError("unsupported", "layout")
    parser, names = expat.ParserCreate(), list[str]()
    declared: int | None = None

    def start(name: str, values: dict[str, str]) -> None:
        nonlocal declared
        names.append(name.rpartition(":")[2])
        # An imaging run (imzML) has its points in another file. The library gives each spectrum with no point, and no error.
        if len(names) > _LEVELS or values.get("accession", "").strip().startswith("IMS:"):
            raise ReadError("unsupported", "layout")
        if len(names) > _DEEPEST:
            return
        # The names stay apart: one text of them would copy a long name again for each element in it.
        place = tuple(names)
        if declared is None and (count := _COUNTS.get(place)):
            if not _NUMBER.fullmatch(text := values.get(count, "").strip(_WHITE)):
                raise ReadError("unsupported", "layout")
            declared = int(text)
        elif declared is not None and place in _POINTS:
            raise _Enough

    def refuse(*_: object) -> None:
        raise ReadError("unsupported", "layout")

    parser.StartElementHandler, parser.EndElementHandler = start, lambda _: names.pop()
    # A run needs no entities, and they can grow without end.
    parser.StartDoctypeDeclHandler = refuse
    remote.seek(0)
    try:
        while remote.tell() < min(remote.size, _HEAD_BYTES):
            parser.Parse(remote.read(_PIECE_BYTES), remote.tell() == remote.size)
    except _Enough:
        pass
    else:
        # A head that ends before the first points did not show the terms of a scan.
        if remote.tell() < remote.size:
            raise ReadError("unsupported", "layout")
    if declared is None:
        raise ReadError("unsupported", "layout")
    return declared


def _check_points(scan: Scan, points: Points) -> None:
    """The library gives a spectrum with no point when the file lost its arrays. It would look like a scan that measured nothing."""
    if scan.points and not len(points.mz):
        raise ReadError("unsupported", "layout")


def _inside(points: Points, edges: tuple[float, float] | None) -> tuple[Array, Array]:
    mz, intensity, _ = points
    if edges is None:
        return mz, intensity
    held = (mz >= edges[0]) & (mz <= edges[1])
    return mz[held], intensity[held]
