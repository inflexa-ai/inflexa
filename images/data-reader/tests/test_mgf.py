"""Lists of spectra in the text format of Mascot (MGF)."""

from collections.abc import Iterator
from pathlib import Path

import numpy as np
import pytest

from tests.client import Reader
from tests.host import Host
from tests.test_spectra import UNSUPPORTED, RunFile

LIST = b"""# a comment
COM=a search
CHARGE=2+ and 3+

BEGIN IONS
TITLE=first
PEPMASS=896.05 25674.3
CHARGE=2+
RTINSECONDS=12.5-13
SCANS=41-43
200.25 30 1+
100.5 10

END IONS
BEGIN IONS
50.5\t7.5
END IONS
BEGIN IONS
MSLEVEL=1
SCANS=50
END IONS
"""


@pytest.fixture
def run(reader: Reader, host: Host, files: Path) -> Iterator[RunFile]:
    made = RunFile(reader, host, files)
    yield made
    made.path.unlink(missing_ok=True)


@pytest.mark.parametrize("end", [b"\n", b"\r\n"])
def test_a_list_of_spectra(run: RunFile, end: bytes) -> None:
    run.path.write_bytes(LIST.replace(b"\n", end))
    before = run.reader.next_line()
    facts = run.read("facts")
    assert (facts.status, facts.json) == (200, {"viewer": "spectra", "scans": 3})
    assert run.reader.line(before)["format"] == "mgf"
    scans = run.read("scans", **{"from": 0, "count": 10}).arrays
    expected: dict[str, list[float]] = {
        "number": [41, 2, 50],
        "level": [2, 2, 1],
        "time": [12.5, np.nan, np.nan],
        "total": [40, 7.5, 0],
        "highest": [30, 7.5, 0],
        "precursor": [896.05, np.nan, np.nan],
    }
    for name, values in expected.items():
        np.testing.assert_allclose(scans[name], values, rtol=1e-6)
    first = run.read("spectrum", scan=0, mz=None)
    assert (first.arrays["mz"].tolist(), first.arrays["intensity"].tolist()) == ([100.5, 200.25], [10, 30])
    assert (first.json["points"], first.json["isProfile"]) == (2, False)
    assert run.read("spectrum", scan=2, mz=None).json["points"] == 0
    assert run.read("spectrum", scan=3, mz=None).refusal == (404, "not_found")


def test_an_ion_over_a_list(run: RunFile) -> None:
    run.path.write_bytes(LIST)
    ion = run.read("ion", mz=[0, 150], level=2).arrays
    assert (ion["scan"].tolist(), ion["intensity"].tolist()) == ([0, 1], [10, 7.5])


def test_a_list_over_many_pieces(run: RunFile) -> None:
    """The reader takes the text in pieces of 4 MiB, thus a spectrum can lie over the end of one."""
    count = 60_000
    one = b"BEGIN IONS\nSCANS=%d\n" + b"".join(b"%d.5 %%d\n" % (100 + at) for at in range(12)) + b"END IONS\n"
    run.path.write_bytes(b"".join(one % (at, *[at + 1] * 12) for at in range(count)))
    assert run.path.stat().st_size > 9 << 20
    scans = run.read("scans", **{"from": 0, "count": count}).arrays
    np.testing.assert_array_equal(scans["number"], np.arange(count))
    np.testing.assert_array_equal(scans["total"], 12 * (np.arange(count) + 1))
    assert run.read("spectrum", scan=count - 1, mz=None).arrays["intensity"].tolist() == [count] * 12


@pytest.mark.parametrize(
    "text",
    [
        LIST[:-10],
        LIST[: LIST.index(b"PEPMASS")],
        LIST.replace(b"END IONS", b"", 1),
        LIST.replace(b"200.25 30 1+", b"200.25"),
        LIST.replace(b"200.25 30 1+", b"200.25 many"),
        LIST.replace(b"200.25 30 1+", b"a line with no meaning"),
    ],
)
def test_a_broken_list(run: RunFile, text: bytes) -> None:
    run.path.write_bytes(text)
    for asked in ({"kind": "facts"}, {"kind": "spectrum", "scan": 0, "mz": None}):
        assert run.read(**asked).refusal == UNSUPPORTED


def test_a_spectrum_that_is_too_large(run: RunFile) -> None:
    run.path.write_bytes(b"BEGIN IONS\n" + b"1 1\n" * 5_000_000 + b"END IONS\n")
    assert run.read("facts").refusal == (422, "too-large")


def test_a_text_that_is_no_list(run: RunFile) -> None:
    run.path.write_bytes(b"The word BEGIN IONS in a sentence.\n")
    assert run.read("facts").refusal == UNSUPPORTED
