"""The viewer of spectra: the scans of a run of a mass spectrometer, one spectrum, and one ion over the run. OpenReadout decodes the
file."""

import json
import re
from typing import IO, Any, NamedTuple, cast

import numpy as np
import openreadout

from data_reader.errors import ReadError
from data_reader.hdf5 import Array
from data_reader.limits import KIB, SPECTRUM_POINTS
from data_reader.remote import Remote
from data_reader.report import Report
from data_reader.request import Read
from data_reader.wire import binary

# A signature, and then "Finnigan", the first maker of these instruments.
_THERMO = b"\x01\xa1" + "Finniga".encode("utf-16-le")
# The terms of the imaging runs. They are in the head of the file, before the first spectrum.
_IMAGING = b'"IMS:1'
# The end of a whole file. A comment can come after it.
_END = re.compile(rb"</(indexedmzML|mzML|mzXML)>\s*(<!--(?:(?!-->).)*-->\s*)*\Z", re.DOTALL)
# The count that an mzML gives for its own spectra.
_DECLARED = re.compile(rb"""<spectrumList\b[^<>]{0,500}\bcount=["'](\d{1,15})["']""")
_HEAD_BYTES, _TAIL_BYTES = 256 * KIB, 1 * KIB
_MARK_OF_UTF_8 = b"\xef\xbb\xbf"
# The names of the library. The log line has the same ones.
_FORMATS = ("thermo-raw", "mzml", "mzxml")
# The library takes the format from the content, and this name only must not tell another one.
_NAME = "run"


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


class Run:
    def __init__(self, remote: Remote, report: Report) -> None:
        declared = None if remote.read(len(_THERMO)) == _THERMO else _checked(remote)
        remote.seek(0)
        # The library needs only `read`, `seek`, and `tell`.
        self._file = openreadout.open(cast(IO[bytes], remote), name=_NAME)
        if self._file.format not in _FORMATS:
            raise ReadError("unsupported", "layout")
        report.format = self._file.format
        self._count = self._counted()
        # With a broken index, the library would leave scans out.
        if not self._count or declared not in (None, self._count):
            raise ReadError("unsupported", "layout")

    def answer(self, read: Read) -> bytes:
        match read.kind:
            case "facts":
                return json.dumps({"viewer": "spectra", "scans": self._count}).encode()
            case "scans":
                return self._scans(read)
            case "spectrum":
                return self._spectrum(read)
            case "ion":
                return self._ion(read)
            case _:
                raise ReadError("not_found", "name")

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

    def _scans(self, read: Read) -> bytes:
        scans: list[Scan] = self._listed({}, read.first, read.count)["scans"] if read.first < self._count else []
        types = {"number": "f8", "level": "i1", "time": "f4", "total": "f4", "highest": "f4", "precursor": "f8"}
        # numpy makes NaN from None.
        arrays = {name: np.array([getattr(scan, name) for scan in scans], f"<{kind}") for name, kind in types.items()}
        return binary({"scans": self._count, "from": read.first, "count": len(scans)}, arrays)

    def _spectrum(self, read: Read) -> bytes:
        if read.scan >= self._count:
            raise ReadError("not_found", "name")
        told = self._file.read_spectrum(read.scan)
        # Only the list tells how many points an empty spectrum must have, and in an mzML it takes the whole file.
        if not len(told["mz"]):
            _check_points(self._listed({}, read.scan, 1)["scans"][0], told)
        mz, intensity = _inside(told, read.mz)
        header = {"points": len(mz), "isProfile": not told["centroided"]}
        if len(mz) > (parts := min(read.limit, SPECTRUM_POINTS)):
            part = np.arange(len(mz)) * parts // len(mz)
            # The last point of each part is its highest one.
            order = np.lexsort((np.nan_to_num(intensity, nan=-np.inf, posinf=np.inf), part))
            shown = order[np.flatnonzero(np.diff(part[order], append=parts))]
            mz, intensity = mz[shown], intensity[shown]
        return binary({**header, "shown": len(mz)}, {"mz": mz.astype("<f8"), "intensity": intensity.astype("<f4")})

    def _ion(self, read: Read) -> bytes:
        listed = self._listed({"ms_level": read.level}, 0, SPECTRUM_POINTS)
        scans: list[Scan] = listed["scans"]
        if listed["matched"] > len(scans):
            raise ReadError("too-large", "answer_size")
        sums = []
        for scan in scans:
            told = self._file.read_spectrum(scan.at, centroid=True)
            _check_points(scan, told)
            sums.append(_inside(told, read.mz)[1].sum(dtype="f8"))
        arrays = {
            "scan": np.array([scan.at for scan in scans], "<i4"),
            "time": np.array([scan.time for scan in scans], "<f4"),
            "intensity": np.array(sums, "<f4"),
        }
        return binary({}, arrays)


def _checked(remote: Remote) -> int | None:
    """Refuse an mzML or an mzXML that the library opens with less than the whole run. Gives the count of spectra that an mzML declares."""
    remote.seek(0)
    head = remote.read(_HEAD_BYTES)
    # An imaging run (imzML) has its points in another file. The library gives each spectrum with no point, and no error.
    if _IMAGING in head:
        raise ReadError("unsupported", "layout")
    # In a file that is cut, the library gives the spectra before the cut as the whole run.
    remote.seek(max(0, remote.size - _TAIL_BYTES))
    if not _END.search(remote.read(_TAIL_BYTES)):
        raise ReadError("unsupported", "layout")
    declared = _DECLARED.search(head)
    return int(declared[1]) if declared else None


def _check_points(scan: Scan, told: dict[str, Any]) -> None:
    """The library gives a spectrum with no point when the file lost its arrays. It would look like a scan that measured nothing."""
    if scan.points and not len(told["mz"]):
        raise ReadError("unsupported", "layout")


def _inside(told: dict[str, Any], edges: tuple[float, float] | None) -> tuple[Array, Array]:
    mz, intensity = told["mz"], told["intensity"]
    if edges is None:
        return mz, intensity
    held = (mz >= edges[0]) & (mz <= edges[1])
    return mz[held], intensity[held]
