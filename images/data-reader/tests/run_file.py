"""Small runs of a mass spectrometer with known points, in mzML and in mzXML."""

import base64
import zlib
from collections.abc import Sequence
from dataclasses import dataclass

import numpy as np

from tests.image_file import Array

_TERM = '<cvParam cvRef="MS" accession="MS:{0}" name="{1}" value="{2}"/>'


@dataclass
class Scan:
    mz: Array
    intensity: Array
    level: int = 1
    # In seconds.
    time: float | None = 0.0
    precursor: float | None = None
    is_profile: bool = False
    has_totals: bool = True


def scan(*points: tuple[float, float], **more: float) -> Scan:
    mz, intensity = zip(*points, strict=True) if points else ((), ())
    return Scan(np.array(mz, "f8"), np.array(intensity, "f4"), **more)  # type: ignore[arg-type] # the names are the ones of the class


def _array(values: Array, kind: str, packed: bytes | None = None) -> str:
    data = zlib.compress(values.tobytes()) if packed is None else packed
    text = base64.b64encode(data).decode()
    size = ("1000523", "64-bit float") if values.dtype.itemsize == 8 else ("1000521", "32-bit float")
    name = ("1000514", "m/z array") if kind == "mz" else ("1000515", "intensity array")
    terms = "".join(_TERM.format(*term, "") for term in (size, ("1000574", "zlib compression"), name))
    return f'<binaryDataArray encodedLength="{len(text)}">{terms}<binary>{text}</binary></binaryDataArray>'


def _spectrum(at: int, one: Scan, packed: bytes | None, more: str) -> str:
    terms = [
        ("1000511", "ms level", one.level),
        ("1000128", "profile spectrum", "") if one.is_profile else ("1000127", "centroid spectrum", ""),
    ]
    if one.has_totals:
        terms += [
            ("1000285", "total ion current", float(one.intensity.sum())),
            ("1000505", "base peak intensity", float(max(one.intensity, default=0))),
        ]
    minutes = (
        ""
        if one.time is None
        else _TERM.format("1000016", "scan start time", one.time / 60).replace("/>", ' unitAccession="UO:0000031" unitName="minute"/>')
    )
    ion = _TERM.format("1000744", "selected ion m/z", one.precursor)
    from_ion = f"<precursorList><precursor><selectedIonList><selectedIon>{ion}</selectedIon></selectedIonList></precursor></precursorList>"
    return (
        f'<spectrum index="{at}" id="scan={at + 101}" defaultArrayLength="{len(one.mz)}">'
        f"{''.join(_TERM.format(*term) for term in terms)}{more}"
        f"<scanList><scan>{minutes}</scan></scanList>{from_ion if one.precursor else ''}"
        f"<binaryDataArrayList>{_array(one.mz, 'mz', packed)}{_array(one.intensity, 'intensity')}</binaryDataArrayList></spectrum>"
    )


def mzml(scans: Sequence[Scan], *, has_index: bool = True, packed: bytes | None = None, more: str = "", head: str = "") -> bytes:
    """`packed` replaces the packed m/z of each scan. `more` goes into each spectrum, and `head` in front of the run."""
    out = bytearray(
        b'<?xml version="1.0" encoding="utf-8"?>\n<indexedmzML xmlns="http://psi.hupo.org/ms/mzml"><mzML version="1.1.0">'
        # Each real file has such a list, and the library names it as a part of the file.
        + b'<cvList count="1"><cv id="MS" fullName="Mass spectrometry ontology" URI=""/></cvList>'
        + f'{head}<run id="a run"><spectrumList count="{len(scans)}">'.encode()
    )
    places = []
    for at, one in enumerate(scans):
        places.append(len(out))
        out += _spectrum(at, one, packed, more).encode()
    out += b"</spectrumList></run></mzML>"
    if has_index:
        place = len(out)
        offsets = "".join(f'<offset idRef="scan={at + 101}">{start}</offset>' for at, start in enumerate(places))
        index = f'<indexList count="1"><index name="spectrum">{offsets}</index></indexList><indexListOffset>{place}</indexListOffset>'
        out += index.encode()
    return bytes(out + b"</indexedmzML>")


def mzxml(scans: Sequence[Scan]) -> bytes:
    out = bytearray(b'<?xml version="1.0"?>\n<mzXML xmlns="http://sashimi.sourceforge.net/schema_revision/mzXML_3.2">')
    out += f'<msRun scanCount="{len(scans)}">'.encode()
    places = []
    for at, one in enumerate(scans):
        places.append(len(out))
        points = np.column_stack([one.mz, one.intensity]).astype(">f8").tobytes()
        totals = (
            f'totIonCurrent="{float(one.intensity.sum())}" basePeakIntensity="{float(max(one.intensity, default=0))}"'
            if one.has_totals
            else ""
        )
        moment = "" if one.time is None else f'retentionTime="PT{one.time}S"'
        ion = "" if one.precursor is None else f"<precursorMz>{one.precursor}</precursorMz>"
        out += (
            f'<scan num="{at + 101}" msLevel="{one.level}" peaksCount="{len(one.mz)}" centroided="{int(not one.is_profile)}" '
            f'{moment} {totals}>{ion}<peaks precision="64" byteOrder="network" contentType="m/z-int" compressionType="none">'
            f"{base64.b64encode(points).decode()}</peaks></scan>"
        ).encode()
    out += b"</msRun>"
    offsets = "".join(f'<offset id="{at + 101}">{start}</offset>' for at, start in enumerate(places))
    return bytes(out) + f'<index name="scan">{offsets}</index><indexOffset>{len(out)}</indexOffset></mzXML>'.encode()
