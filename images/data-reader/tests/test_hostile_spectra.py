"""Broken and hostile runs of a mass spectrometer. Each gives an answer of the contract, and no run stops the reads of another file."""

import re
import zlib
from collections.abc import Iterator
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any

import numpy as np
import pytest

from tests.client import Answer, Reader
from tests.host import Host
from tests.run_file import Scan, mzml, mzxml, scan
from tests.test_spectra import THERMO, RunFile

UNSUPPORTED = (422, "unsupported")
REFUSALS = {UNSUPPORTED, (422, "too-large")}
RUN = [scan((100.5, 10 + at), (200.25, 30), (300, 5), time=at) for at in range(8)]
GOOD = {"mzml": mzml(RUN), "no index": mzml(RUN, has_index=False), "mzxml": mzxml(RUN), "thermo": THERMO}
READS: list[dict[str, Any]] = [
    {"kind": "facts"},
    {"kind": "scans", "from": 0, "count": 100},
    {"kind": "spectrum", "scan": 0, "mz": None},
    {"kind": "spectrum", "scan": 7, "mz": None},
    {"kind": "ion", "mz": [0, 1_000], "level": 1},
]

NO_POINTS = [Scan(np.empty(0), np.empty(0, "f4"), time=1)] * 2


def imaging(accession: str) -> str:
    return f'<cvParam cvRef="IMS" accession="{accession}" name="a term of an imaging run" value=""/>'


@pytest.fixture
def run(reader: Reader, host: Host, files: Path) -> Iterator[RunFile]:
    made = RunFile(reader, host, files)
    yield made
    made.path.unlink(missing_ok=True)


def shown(answer: Answer) -> Any:
    return answer.refusal if answer.status != 200 else (answer.json, {name: values.tobytes() for name, values in answer.arrays.items()})


@pytest.mark.parametrize("part", range(1, 12))
@pytest.mark.parametrize("name", GOOD)
def test_a_run_that_is_cut(run: RunFile, name: str, part: int) -> None:
    """A run opens as a whole, or it does not open. The library alone would give the spectra before the cut as the whole run."""
    run.path.write_bytes(GOOD[name])
    good = [shown(run.read(**read)) for read in READS]
    run.path.write_bytes(GOOD[name][: len(GOOD[name]) * part // 12])
    for at, read in enumerate(READS):
        answer = run.read(**read)
        assert answer.refusal in REFUSALS or shown(answer) == good[at]


@pytest.mark.parametrize(
    ("after", "is_whole"),
    [
        (b"\n<!-- one --> <!----><!-- </mzML> -->\n", True),
        (b"<!--" + b"--><!--" * 140 + b"-->", True),
        (b"<!--" + b"--><!--" * 140, False),
        (b"<!--" + b"--><!--" * 140 + b"-->x", False),
        (b"<!-- no end", False),
        (b"<spectrum/>", False),
    ],
)
def test_what_comes_after_the_end_of_a_run(run: RunFile, after: bytes, is_whole: bool) -> None:
    run.path.write_bytes(GOOD["mzml"] + after)
    answer = run.read("facts")
    assert answer.status == 200 if is_whole else answer.refusal in REFUSALS


@pytest.mark.parametrize("name", GOOD)
def test_bytes_that_are_wrong(run: RunFile, name: str) -> None:
    whole = np.frombuffer(GOOD[name], "u1")
    for seed in range(15):
        random = np.random.default_rng(seed)
        changed = whole.copy()
        places = random.integers(0, len(whole), 12)
        changed[places] = random.choice([0, 1, 0x39, 0x7F, 0x80, 0xFF], 12)
        run.path.write_bytes(changed.tobytes())
        for read in READS:
            answer = run.read(**read)
            assert answer.status == 200 or answer.refusal in {*REFUSALS, (404, "not_found")}, (seed, read)


def test_points_that_unpack_without_end(run: RunFile) -> None:
    """The spectrum says that it has 3 points, and they unpack to 1 GiB. The library unpacks only 3 of them."""
    packer = zlib.compressobj(9)
    endless = b"".join(packer.compress(bytes(1 << 24)) for _ in range(64)) + packer.flush()
    run.path.write_bytes(mzml(RUN, packed=endless))
    before = run.reader.next_line()
    answer = run.read("spectrum", scan=0, mz=None)
    assert answer.refusal in REFUSALS or len(answer.arrays["mz"]) == 3
    assert run.reader.line(before)["memory_bytes"] < 300 << 20


def test_an_optical_detector(run: RunFile) -> None:
    """It has wavelengths and no masses."""
    detector = '<cvParam cvRef="MS" accession="MS:1000804" name="electromagnetic radiation spectrum" value=""/>'
    run.path.write_bytes(mzml(RUN, more=detector))
    assert run.read("spectrum", scan=0, mz=None).refusal == UNSUPPORTED
    assert run.read("ion", mz=[0, 1_000], level=1).refusal == UNSUPPORTED


@pytest.mark.parametrize("accession", ["IMS:1000030", " IMS:1000030", "&#9;IMS:1000030"])
def test_an_imaging_run(run: RunFile, accession: str) -> None:
    """The points are in another file, and each spectrum would look empty."""
    head = f"<fileDescription><fileContent>{imaging(accession)}</fileContent></fileDescription>"
    run.path.write_bytes(mzml(NO_POINTS, head=head))
    assert run.read("facts").refusal == UNSUPPORTED


@pytest.mark.parametrize("before", ["", "<binary/>", "<peaks/>", "<x:binary/>"])
def test_an_imaging_run_that_only_its_spectra_name(run: RunFile, before: str) -> None:
    """Only the points of a scan end the look at its terms, and not an element with that name at another place."""
    run.path.write_bytes(mzml(NO_POINTS, more=before + imaging("IMS:1000101")))
    assert run.read("facts").refusal == UNSUPPORTED
    whole = mzml(NO_POINTS, more=imaging("IMS:1000101"), has_index=False)
    run.path.write_bytes(whole.replace(b"<spectrum ", before.encode() + b"<spectrum ", 1))
    assert run.read("facts").refusal == UNSUPPORTED


def test_a_first_scan_after_the_head(run: RunFile) -> None:
    """The reader did not see the terms of a scan, thus it does not show the run."""
    whole = mzml(NO_POINTS, more=imaging("IMS:1000101"), has_index=False)
    run.path.write_bytes(whole.replace(b"<spectrum ", b"<!--" + b" " * (5 << 20) + b"--><spectrum ", 1))
    assert run.read("facts").refusal == UNSUPPORTED


def test_a_run_with_no_points_that_is_no_imaging_run(run: RunFile) -> None:
    run.path.write_bytes(mzml(NO_POINTS))
    assert run.read("facts").json["scans"] == len(NO_POINTS)


def test_a_text_that_grows_without_end(run: RunFile) -> None:
    entities = "".join(f'<!ENTITY e{at} "{f"&e{at - 1};" * 10}">' for at in range(1, 12))
    whole = mzml(RUN, head="<x>&e11;</x>").replace(
        b"<indexedmzML", f'<!DOCTYPE x [<!ENTITY e0 "aaaaaaaaaa">{entities}]><indexedmzML'.encode(), 1
    )
    run.path.write_bytes(whole)
    before = run.reader.next_line()
    answer = run.read("facts")
    assert answer.status == 200 or answer.refusal in REFUSALS
    assert run.reader.line(before)["memory_bytes"] < 300 << 20


def test_counts_that_are_wrong(run: RunFile) -> None:
    huge = str(1 << 40).encode()
    run.path.write_bytes(GOOD["no index"].replace(b'defaultArrayLength="3"', b'defaultArrayLength="' + huge + b'"'))
    for read in READS[2:]:
        assert run.read(**read).refusal in REFUSALS, read
    run.path.write_bytes(GOOD["no index"].replace(b'name="ms level" value="1"', b'name="ms level" value="999"'))
    assert run.read("scans", **{"from": 0, "count": 1}).refusal == UNSUPPORTED
    assert run.read("ion", mz=[0, 1_000], level=1).arrays["scan"].tolist() == []


@pytest.mark.parametrize(
    ("name", "points"), [("mzml", rb"<binaryDataArrayList>.*?</binaryDataArrayList>"), ("mzxml", rb"<peaks .*?</peaks>")]
)
def test_a_spectrum_that_lost_its_points(run: RunFile, name: str, points: bytes) -> None:
    """It says that it has 3 points. It must not look like a scan that measured nothing."""
    whole = re.sub(points, b"", GOOD[name], count=1)
    run.path.write_bytes(re.sub(rb"<index(List| ).*(?=</(indexedmzML|mzXML)>)", b"", whole, flags=re.DOTALL))
    assert run.read("spectrum", scan=0, mz=None).refusal == UNSUPPORTED
    assert run.read("ion", mz=[0, 1_000], level=1).refusal == UNSUPPORTED
    assert run.read("spectrum", scan=1, mz=None).json["points"] == 3


def test_an_index_of_an_mzxml_that_names_more_scans(run: RunFile) -> None:
    """The library finds that the index is wrong, and it finds the scans itself."""
    run.path.write_bytes(GOOD["mzxml"].replace(b"</index>", b'<offset id="109">7</offset></index>'))
    assert run.read("facts").json["scans"] == run.read("scans", **{"from": 0, "count": 100}).json["count"] == len(RUN)
    assert run.read("spectrum", scan=len(RUN), mz=None).refusal == (404, "not_found")


def without_a_scan(name: str) -> bytes:
    """The index does not name the third scan, and the file still declares all 8."""
    start = GOOD[name].index({"mzml": b'<offset idRef="scan=103"', "mzxml": b'<offset id="103"'}[name])
    return GOOD[name][:start] + GOOD[name][GOOD[name].index(b"</offset>", start) + len(b"</offset>") :]


# The start tag of the list, and what comes before the run. Each one is XML, and the count is 8 or not clear.
DECLARED = {
    "as each program writes it": (b'<spectrumList count="8">', b""),
    "single quotes": (b"<spectrumList count='8'>", b""),
    "spaces": (b'<spectrumList count\t=\n"8" >', b""),
    "zeros in front": (b'<spectrumList count="0000000000000000000000008">', b""),
    "another count after it": (b'<spectrumList count="8" data-count="7">', b""),
    "a count of another space of names": (b'<spectrumList count="8" xmlns:x="x" x:count="7">', b""),
    "a count in a text": (b'<spectrumList count="8" a=" count=\'7\'">', b""),
    "an end mark in a text": (b'<spectrumList a=">" count="8">', b""),
    "a long text in front": (b'<spectrumList a="' + bytes(b"a" * 1_000) + b'" count="8">', b""),
    "no count": (b"<spectrumList>", b""),
    "two counts": (b'<spectrumList count="8" count="7">', b""),
    "no number": (b'<spectrumList count="7_">', b""),
    "a comment with another list": (b'<spectrumList count="8">', b'<!-- <run><spectrumList count="7"> -->'),
    "another list outside of the run": (b'<spectrumList count="8">', b'<x><spectrumList count="7"/></x>'),
    "a long comment in front": (b'<spectrumList count="8">', b"<!--" + b"a" * 300_000 + b"-->"),
}


def moved(data: bytes, by: int) -> bytes:
    """The places of an index after more bytes in front of the run."""
    return re.sub(rb"(<offset [^>]*>|<indexListOffset>)(\d+)", lambda found: found[1] + str(int(found[2]) + by).encode(), data)


@pytest.mark.parametrize("form", DECLARED)
def test_an_index_that_leaves_a_scan_out(run: RunFile, form: str) -> None:
    tag, before = DECLARED[form]

    def changed(data: bytes) -> bytes:
        more = len(before) + len(tag) - len(b'<spectrumList count="8">')
        return moved(data, more).replace(b'<run id="a run">', before + b'<run id="a run">').replace(b'<spectrumList count="8">', tag)

    run.path.write_bytes(changed(GOOD["mzml"]))
    whole = run.read("facts")
    assert whole.refusal == UNSUPPORTED if form in ("no count", "two counts", "no number") else whole.json["scans"] == 8
    run.path.write_bytes(changed(without_a_scan("mzml")))
    assert run.read("facts").refusal == UNSUPPORTED


def test_an_index_of_an_mzxml_that_leaves_a_scan_out(run: RunFile) -> None:
    run.path.write_bytes(without_a_scan("mzxml"))
    assert run.read("facts").refusal == UNSUPPORTED
    run.path.write_bytes(GOOD["mzxml"].replace(b' scanCount="8"', b""))
    assert run.read("facts").refusal == UNSUPPORTED


def test_a_head_with_no_end(run: RunFile) -> None:
    """The reader does not go through the whole file for the start of the list."""
    run.path.write_bytes(mzml(RUN, has_index=False, head=f"<x a='{'a' * (40 << 20)}'/>"))
    before = run.reader.next_line()
    assert run.read("facts").refusal in REFUSALS
    assert run.reader.line(before)["storage_bytes"] < 10 << 20


def test_a_name_that_is_as_long_as_the_head(run: RunFile) -> None:
    """The time must not grow with the length of a name times the count of the elements in it."""
    name = "a" * (2 << 20)
    run.path.write_bytes(f"<{name}>{'<b/>' * 400_000}</{name}></mzML>".encode())
    before = run.reader.next_line()
    assert run.read("facts").refusal == UNSUPPORTED
    assert run.reader.line(before)["decoder_ms"] < 5_000


def test_elements_inside_of_elements_without_end(run: RunFile) -> None:
    run.path.write_bytes(b"<a>" * 1_300_000 + b"</mzML>")
    before = run.reader.next_line()
    assert run.read("facts").refusal == UNSUPPORTED
    assert run.reader.line(before)["memory_bytes"] < 150 << 20


def test_a_file_with_its_own_entities(run: RunFile) -> None:
    run.path.write_bytes(GOOD["no index"].replace(b"<indexedmzML", b'<!DOCTYPE x [<!ENTITY e "8">]><indexedmzML', 1))
    assert run.read("facts").refusal == UNSUPPORTED


def test_a_run_that_is_too_large_for_its_list(run: RunFile) -> None:
    """The scans are small, thus a request for the head of one also takes its points. The facts come from the index."""
    points = np.random.default_rng(0).random(7_000)
    data = mzml([Scan(points, points.astype("f4"), time=at) for at in range(5_600)])
    assert len(data) > 520 << 20
    run.path.write_bytes(data)
    assert run.read("facts").json["scans"] == 5_600
    assert run.read("spectrum", scan=5_599, mz=None, limit=500_000).json["points"] == 7_000
    assert run.read("scans", **{"from": 0, "count": 1}).refusal == (422, "too-large")
    assert run.read("ion", mz=[0, 1], level=1).refusal == (422, "too-large")


@pytest.mark.parametrize("data", [b"<html><body>a page</body></html>", b"<?xml version='1.0'?><svg/>", b"<" * 100_000, THERMO[:18]])
def test_another_file_that_looks_like_a_run(run: RunFile, data: bytes) -> None:
    run.path.write_bytes(data)
    assert run.read("facts").refusal == UNSUPPORTED


def test_a_good_file_beside_hostile_runs(run: RunFile, host: Host, reader: Reader) -> None:
    run.path.write_bytes(GOOD["mzml"][:900])
    with ThreadPoolExecutor(4) as pool:
        broken = [pool.submit(run.read, "scans", **{"from": 0, "count": 1}) for _ in range(3)]
        assert reader.read(host.grant("dense.h5ad"), "facts").status == 200
        assert all(one.result().refusal in REFUSALS for one in broken)
