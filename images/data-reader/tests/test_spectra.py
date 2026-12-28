"""The runs of mass spectrometers in the viewer of spectra. The points are known: the tests make mzML and mzXML, and the Thermo file is a
public one (`tests/spectra/README.md`), whose instrument stored the total of each scan."""

import re
from collections.abc import Callable, Iterator, Sequence
from itertools import pairwise
from pathlib import Path
from typing import Any

import numpy as np
import pytest

from tests.client import Answer, Reader
from tests.host import Host
from tests.run_file import Scan, mzml, mzxml, scan

THERMO = (Path(__file__).parent / "spectra" / "run.raw").read_bytes()
UNSUPPORTED = (422, "unsupported")
FULL = scan((100.5, 10), (200.25, 30), (300, 5), time=1.5)
FRAGMENTS = scan((50, 7), (150.125, 9), time=2.25, level=2, precursor=200.25)
LATER = scan((100.5, 20), (300, 50), time=3)
RUN = [FULL, FRAGMENTS, LATER]
FORMATS: dict[str, Callable[[Sequence[Scan]], bytes]] = {"mzml": mzml, "mzxml": mzxml}


class RunFile:
    def __init__(self, reader: Reader, host: Host, folder: Path) -> None:
        self.reader, self.host, self.path = reader, host, folder / "run"

    def read(self, kind: str, *, limit: int = 1_000, **asked: Any) -> Answer:
        return self.reader.read(self.host.grant(self.path.name), kind, limit=limit, **asked)

    def told(self, data: bytes, kind: str, **asked: Any) -> dict[str, Any]:
        """The log line of a read of these bytes."""
        self.path.write_bytes(data)
        before = self.reader.next_line()
        assert self.read(kind, **asked).status == 200
        return self.reader.line(before)


@pytest.fixture
def run(reader: Reader, host: Host, files: Path) -> Iterator[RunFile]:
    made = RunFile(reader, host, files)
    yield made
    made.path.unlink(missing_ok=True)


@pytest.mark.parametrize("name", FORMATS)
def test_a_run(run: RunFile, name: str) -> None:
    run.path.write_bytes(FORMATS[name](RUN))
    before = run.reader.next_line()
    facts = run.read("facts")
    assert (facts.status, facts.json) == (200, {"viewer": "spectra", "scans": 3})
    assert run.reader.line(before)["format"] == name
    scans = run.read("scans", **{"from": 0, "count": 170_000})
    assert {name: scans.json[name] for name in ("scans", "from", "count")} == {"scans": 3, "from": 0, "count": 3}
    np.testing.assert_array_equal(scans.arrays["number"], [101, 102, 103])
    np.testing.assert_array_equal(scans.arrays["level"], [1, 2, 1])
    np.testing.assert_allclose(scans.arrays["time"], [1.5, 2.25, 3])
    np.testing.assert_array_equal(scans.arrays["total"], [45, 16, 70])
    np.testing.assert_array_equal(scans.arrays["highest"], [30, 9, 50])
    np.testing.assert_array_equal(scans.arrays["precursor"], [np.nan, 200.25, np.nan])
    for at, one in enumerate(RUN):
        found = run.read("spectrum", scan=at, mz=None)
        assert {name: found.json[name] for name in ("points", "shown", "isProfile")} == {
            "points": len(one.mz),
            "shown": len(one.mz),
            "isProfile": False,
        }
        np.testing.assert_array_equal(found.arrays["mz"], one.mz)
        np.testing.assert_array_equal(found.arrays["intensity"], one.intensity)


def test_a_part_of_the_scans(run: RunFile) -> None:
    run.path.write_bytes(mzml([FULL] * 8))
    last = run.read("scans", **{"from": 5, "count": 10})
    assert (last.json["scans"], last.json["count"], last.arrays["number"].tolist()) == (8, 3, [106, 107, 108])
    for first in (8, 1 << 53 - 1):
        assert run.read("scans", **{"from": first, "count": 1}).json["count"] == 0


@pytest.mark.parametrize("name", FORMATS)
def test_values_that_the_file_does_not_have(run: RunFile, name: str) -> None:
    run.path.write_bytes(FORMATS[name]([Scan(FULL.mz, FULL.intensity, time=None, has_totals=False)]))
    arrays = run.read("scans", **{"from": 0, "count": 1}).arrays
    assert all(np.isnan(arrays[each]).all() for each in ("time", "total", "highest", "precursor"))


def test_a_range_of_a_spectrum(run: RunFile) -> None:
    run.path.write_bytes(mzml(RUN))
    found = run.read("spectrum", scan=0, mz=[100.5, 200.25])
    assert (found.arrays["mz"].tolist(), found.arrays["intensity"].tolist(), found.json["points"]) == ([100.5, 200.25], [10, 30], 2)
    nothing = run.read("spectrum", scan=0, mz=[400, 500])
    assert (nothing.status, nothing.json["points"], len(nothing.arrays["mz"])) == (200, 0, 0)


def test_more_points_than_the_limit(run: RunFile) -> None:
    mz = np.linspace(100, 1_000, 100_000)
    intensity = np.random.default_rng(0).random(100_000).astype("f4")
    intensity[54_321] = 1e6
    run.path.write_bytes(mzml([Scan(mz, intensity, is_profile=True)]))
    found = run.read("spectrum", scan=0, mz=None, limit=999)
    assert (found.json["points"], found.json["shown"], found.json["isProfile"]) == (100_000, 999, True)
    edges = [-(-at * 100_000 // 999) for at in range(1_000)]
    best = [first + int(intensity[first:end].argmax()) for first, end in pairwise(edges)]
    np.testing.assert_array_equal(found.arrays["mz"], mz[best])
    np.testing.assert_array_equal(found.arrays["intensity"], intensity[best])
    assert 1e6 in found.arrays["intensity"]


def test_a_point_with_no_number_does_not_hide_a_peak(run: RunFile) -> None:
    run.path.write_bytes(mzml([scan((1, 2), (2, 6), (3, float("nan")), (4, 1)), scan((1, float("inf")), (2, 3e38))]))
    assert run.read("spectrum", scan=0, mz=None, limit=1).arrays["intensity"].tolist() == [6]
    assert run.read("spectrum", scan=1, mz=None, limit=1).arrays["mz"].tolist() == [1]
    least = float(np.finfo("f4").min)
    run.path.write_bytes(mzml([scan((1, least), (2, float("-inf")))]))
    assert run.read("spectrum", scan=0, mz=None, limit=1).arrays["mz"].tolist() == [1]


@pytest.mark.parametrize("encoding", ["UTF-8", "ISO-8859-1", "windows-1252", "US-ASCII"])
@pytest.mark.parametrize("name", FORMATS)
def test_a_text_in_another_encoding(run: RunFile, name: str, encoding: str) -> None:
    """The process that decodes cannot load a codec after its lock."""
    start = f'<?xml version="1.0" encoding="{encoding}"?>'.encode()
    # Without its index, a file can have a head of another length.
    whole = re.sub(rb"<index(List| ).*(?=</(indexedmzML|mzXML)>)", b"", FORMATS[name](RUN), flags=re.DOTALL)
    whole = re.sub(rb"<\?xml[^>]*\?>", start, whole)
    run.path.write_bytes(whole)
    assert run.read("facts").json == {"viewer": "spectra", "scans": 3}


def test_a_spectrum_that_is_larger_than_an_answer(run: RunFile) -> None:
    mz = np.linspace(100, 1_000, 450_000)
    run.path.write_bytes(mzml([Scan(mz, np.ones(len(mz), "f4"))]))
    found = run.read("spectrum", scan=0, mz=None, limit=500_000)
    assert (found.status, found.json["points"], found.json["shown"]) == (200, 450_000, 400_000)


@pytest.mark.parametrize("name", FORMATS)
def test_an_ion(run: RunFile, name: str) -> None:
    run.path.write_bytes(FORMATS[name](RUN))
    found = run.read("ion", mz=[200, 200.25], level=1)
    assert [found.arrays[each].tolist() for each in ("scan", "time", "intensity")] == [[0, 2], [1.5, 3], [30, 0]]
    assert run.read("ion", mz=[0, 1_000], level=2).arrays["intensity"].tolist() == [16]
    assert run.read("ion", mz=[0, 1_000], level=3).arrays["scan"].tolist() == []


def test_a_thermo_run(run: RunFile) -> None:
    run.path.write_bytes(THERMO)
    assert run.read("facts").json == {"viewer": "spectra", "scans": 13}
    scans = run.read("scans", **{"from": 0, "count": 100}).arrays
    assert (scans["number"].tolist(), set(scans["level"].tolist())) == (list(range(1, 14)), {2})
    np.testing.assert_allclose(scans["precursor"], 869.5)
    np.testing.assert_allclose(scans["time"][[0, -1]], [0.520796754, 65.168568])
    ion = run.read("ion", mz=[0, 10_000], level=2).arrays
    np.testing.assert_allclose(ion["intensity"], scans["total"], rtol=1e-5)
    profile = run.read("spectrum", scan=0, mz=None, limit=500_000)
    assert (profile.json["isProfile"], profile.json["points"]) == (True, 1_891)
    np.testing.assert_allclose(profile.arrays["intensity"].max(), scans["highest"][0], rtol=0.2)


@pytest.mark.parametrize("name", FORMATS)
def test_the_facts_and_a_spectrum_do_not_take_the_whole_file(run: RunFile, name: str) -> None:
    random = np.random.default_rng(0)
    data = FORMATS[name]([Scan(np.sort(random.random(20_000)), random.random(20_000).astype("f4"), time=at) for at in range(200)])
    assert len(data) > 40_000_000
    assert run.told(data, "facts")["storage_bytes"] < len(data) / 10
    assert run.told(data, "spectrum", scan=150, mz=None, limit=500_000)["storage_bytes"] < len(data) / 10


def test_a_scan_of_a_page_is_the_one_that_opens(run: RunFile) -> None:
    run.path.write_bytes(mzml([scan((100 + at, at + 1), time=at) for at in range(9)]))
    page = run.read("scans", **{"from": 5, "count": 3})
    assert page.arrays["total"].tolist() == [6, 7, 8]
    assert run.read("spectrum", scan=5 + 2, mz=None).arrays["intensity"].tolist() == [8]


@pytest.mark.parametrize("name", FORMATS)
def test_a_run_with_many_scans(run: RunFile, name: str) -> None:
    run.path.write_bytes(FORMATS[name]([FULL] * 2_500))
    assert run.read("facts").json["scans"] == 2_500
    assert run.read("spectrum", scan=2_499, mz=None).json["points"] == 3


def test_a_level_that_the_file_does_not_have(run: RunFile) -> None:
    whole = mzml([FULL, FRAGMENTS])
    run.path.write_bytes(re.sub(rb'<cvParam [^>]*name="ms level"[^>]*/>', b"", whole.split(b"<indexList")[0]) + b"</indexedmzML>")
    assert run.read("scans", **{"from": 0, "count": 2}).arrays["level"].tolist() in ([0, 0], [1, 1])


def test_a_number_of_a_scan_that_is_very_large(run: RunFile) -> None:
    run.path.write_bytes(mzml([FULL]).replace(b"scan=101", b"scan=4294967301"))
    assert run.read("scans", **{"from": 0, "count": 1}).arrays["number"].tolist() == [4_294_967_301]


def test_a_comment_after_the_run(run: RunFile) -> None:
    run.path.write_bytes(mzml(RUN) + b"\n<!-- made by a program -->\n")
    assert run.read("facts").json["scans"] == 3


def test_a_run_with_no_index(run: RunFile) -> None:
    run.path.write_bytes(mzml(RUN, has_index=False))
    assert run.read("facts").json["scans"] == 3
    assert run.read("spectrum", scan=2, mz=None).arrays["mz"].tolist() == [100.5, 300]


@pytest.mark.parametrize("name", FORMATS)
def test_a_run_with_no_spectrum(run: RunFile, name: str) -> None:
    run.path.write_bytes(FORMATS[name]([]))
    assert run.read("facts").refusal == UNSUPPORTED


def test_a_run_with_only_a_chromatogram(run: RunFile) -> None:
    line = '<chromatogramList count="1"><chromatogram index="0" id="TIC" defaultArrayLength="0"/></chromatogramList>'
    run.path.write_bytes(mzml([], has_index=False).replace(b"</run>", line.encode() + b"</run>"))
    assert run.read("facts").refusal == UNSUPPORTED


def test_a_scan_that_is_not_there(run: RunFile) -> None:
    run.path.write_bytes(mzml(RUN))
    assert run.read("spectrum", scan=3, mz=None).refusal == (404, "not_found")
    assert run.read("map", map="X_umap").refusal == (404, "not_found")


@pytest.mark.parametrize("asked", [{"kind": "scans", "from": 0, "count": 1}, {"kind": "spectrum", "scan": 0, "mz": None}])
def test_a_read_of_spectra_from_a_file_of_cells(reader: Reader, host: Host, asked: dict[str, Any]) -> None:
    before = reader.next_line()
    region = {"map": "X_umap", "x": [0, 1], "y": [0, 1]}
    assert reader.read(host.grant("dense.h5ad"), limit=1, region=region, **asked).refusal == (404, "not_found")
    assert reader.line(before)["matching"] is None


@pytest.mark.parametrize(
    "asked",
    [
        {"kind": "scans", "from": 0, "count": 170_001},
        {"kind": "scans", "from": -1, "count": 1},
        {"kind": "scans", "count": 1},
        {"kind": "spectrum", "scan": 0},
        {"kind": "spectrum", "scan": 1.5, "mz": None},
        {"kind": "spectrum", "scan": 0, "mz": [1]},
        {"kind": "ion", "mz": None, "level": 1},
        {"kind": "ion", "mz": [1, 2], "level": 0},
        {"kind": "ion", "mz": [1, 2], "level": 128},
    ],
)
def test_a_request_with_a_wrong_form(run: RunFile, asked: dict[str, Any]) -> None:
    run.path.write_bytes(mzml(RUN))
    assert run.read(**asked).refusal == (400, "bad_request")
