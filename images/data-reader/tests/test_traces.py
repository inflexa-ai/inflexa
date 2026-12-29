"""How ranges of m/z change over a run. The points are known, and the library that reads the Thermo file gives the numbers for it."""

from collections.abc import Iterator
from pathlib import Path
from typing import Any

import numpy as np
import openreadout
import pytest

from tests.client import Answer, Reader
from tests.host import Host
from tests.run_file import Scan, mzml, mzxml, scan

REAL = Path(__file__).parent / "spectra" / "run.raw"
BAD = (400, "bad_request")
# A peak at m/z 200 that goes up and down, a constant one at 300, and one scan of fragments between two of them.
HEIGHTS = [0, 10, 40, 100, 60, 20, 0, 0]
TIMES = [10.0 * at for at in range(8)]
PEAK = [scan((200, height), (300, 5), time=time) for height, time in zip(HEIGHTS, TIMES, strict=True)]
RUN = [*PEAK[:4], scan((90, 3), time=31, level=2, precursor=200), scan((90, 8), time=32, level=2, precursor=300), *PEAK[4:]]


class Run:
    def __init__(self, reader: Reader, host: Host, folder: Path) -> None:
        self.reader, self.host, self.path = reader, host, folder / "run"

    def write(self, scans: list[Scan], form: Any = mzml) -> None:
        self.path.write_bytes(form(scans))

    def ask(self, ranges: list[list[float]], **asked: Any) -> Answer:
        question = {"level": 1, "time": None, "precursor": None, "windows": 1, **asked}
        return self.reader.read(self.host.grant(self.path.name), "trace", ranges=ranges, **question)

    def told(self, ranges: list[list[float]], **asked: Any) -> dict[str, Any]:
        answer = self.ask(ranges, **asked)
        assert answer.status == 200, answer.json
        return answer.json


@pytest.fixture
def run(reader: Reader, host: Host, files: Path) -> Iterator[Run]:
    made = Run(reader, host, files)
    yield made
    made.path.unlink(missing_ok=True)


@pytest.mark.parametrize("form", [mzml, mzxml])
def test_a_peak_over_the_run(run: Run, form: Any) -> None:
    run.write(RUN, form)
    told = run.told([[199.9, 200.1], [300, 300]], windows=2)
    assert (told["scans"], told["levelScans"], told["levelTime"], told["isProfile"]) == (8, 8, [0, 70], False)
    peak, constant = told["ranges"]
    np.testing.assert_allclose(peak.pop("area"), np.trapezoid(HEIGHTS, TIMES))
    # At half of 100, only the scans with 100 and 60 are left.
    assert peak == {
        "scans": 5,
        "sum": 230,
        "highest": {"scan": 104, "time": 30, "intensity": 100},
        "half": [30, 40],
        "windows": [37.5, 20],
        "beside": None,
    }
    assert (constant["scans"], constant["sum"], constant["windows"]) == (8, 40, [5, 5])
    assert told["total"]["sum"] == 270
    assert told["windows"] == [{"from": 0, "to": 35, "scans": 4}, {"from": 35, "to": 70, "scans": 4}]
    assert told["loudest"] == {"scan": 104, "time": 30, "peaks": [[200, 100], [300, 5]]}


def test_a_part_of_the_run(run: Run) -> None:
    run.write(RUN)
    part = run.told([[200, 200]], time=[15, 40])
    assert (part["scans"], part["levelScans"], part["ranges"][0]["sum"]) == (3, 8, 200)
    fragments = run.told([[90, 90]], level=2, precursor=[299.5, 300.5])
    assert (fragments["scans"], fragments["levelScans"], fragments["ranges"][0]["sum"]) == (1, 2, 8)


def test_no_peak_there(run: Run) -> None:
    """The answer names the highest peak beside a range with none, because a wrong calibration moves each peak."""
    run.write(RUN)
    [near, far] = run.told([[200.02, 200.04], [500, 501]])["ranges"]
    empty = {"scans": 0, "sum": 0, "highest": None, "area": None, "half": None, "windows": [0]}
    assert near == {**empty, "beside": [200, 100]}
    assert far == {**empty, "beside": None}
    nothing = run.told([[200, 200]], level=3)
    assert (nothing["scans"], nothing["levelScans"], nothing["levelTime"], nothing["loudest"]) == (0, 0, None, None)
    outside = run.told([[200, 200]], time=[900, 901])
    assert (outside["scans"], outside["levelScans"], outside["levelTime"]) == (0, 8, [0, 70])


def test_a_run_with_no_times(run: Run) -> None:
    run.write([scan((200, 5), time=None), scan((200, 9), time=None)])  # type: ignore[arg-type] # a time can be absent
    told = run.told([[200, 200]], windows=3)
    [one] = told["ranges"]
    assert (one["sum"], one["area"], one["half"], one["highest"]["time"]) == (14, None, None, None)
    assert told["windows"][0] == {"from": None, "to": None, "scans": 2}


def test_a_real_run(run: Run) -> None:
    run.path.write_bytes(REAL.read_bytes())
    file = openreadout.open(str(REAL))
    level = file.scans()["scans"][0]["ms_level"]
    scans = file.scans(ms_level=level)["scans"]
    ranges = [[400.0, 420.0], [810.4, 810.45], [600.0, 700.0]]
    points = [file.read_spectrum(one["index"], centroid=True) for one in scans]
    times = [one["rt_s"] for one in scans]
    told = run.told(ranges, level=level)
    assert told["scans"] == len(scans) > 0
    for (low, high), one in zip(ranges, told["ranges"], strict=True):
        sums = [sum(b for a, b in zip(p["mz"].tolist(), p["intensity"].tolist(), strict=True) if low <= a <= high) for p in points]
        np.testing.assert_allclose(one["sum"], sum(sums), rtol=1e-6)
        if any(sums):
            np.testing.assert_allclose([one["area"], one["highest"]["intensity"]], [np.trapezoid(sums, times), max(sums)], rtol=1e-6)


def test_a_wrong_question(run: Run) -> None:
    run.write(RUN)
    assert run.ask([[2, 1]]).refusal == BAD
    assert run.ask([[1, 2]] * 51).refusal == BAD
    assert run.ask([], windows=0).refusal == BAD
    assert run.ask([], time=[3, 1]).refusal == BAD
    assert run.reader.read(run.host.grant("run"), "pairs", resolution=0, parts=[{"x": [0, 1], "y": [0, 1]}]).refusal == (404, "not_found")
