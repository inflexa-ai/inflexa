"""The events of cytometers (FCS) in the viewer of cells. The files are made here, thus each value is known."""

from collections.abc import Iterator, Sequence
from pathlib import Path
from typing import Any

import numpy as np
import pytest

from tests.client import Answer, Reader
from tests.host import Host
from tests.image_file import Array

UNSUPPORTED = (422, "unsupported")
EVENTS = 900
RANDOM = np.random.default_rng(7)
STORED = np.column_stack([np.arange(EVENTS), RANDOM.uniform(0, 260_000, (EVENTS, 2)), RANDOM.normal(500, 300, (EVENTS, 2))]).astype("f4")
# The detector, and the marker.
CHANNELS = [("Time", ""), ("FSC-A", ""), ("SSC-A", ""), ("FITC-A", "CD20"), ("PE-A", "CD10")]
SPILLOVER = np.array([[1, 0.2], [0.05, 1]])


def fcs(
    values: Array = STORED,
    channels: Sequence[tuple[str, str]] = CHANNELS,
    names: dict[str, str] | None = None,
    *,
    version: str = "FCS3.1",
    events: int | None = None,
    start: int = 4_096,
) -> bytes:
    """`events` is the count that the file declares, when it lies."""
    bits, kind = (32, "F") if values.dtype.kind == "f" else (16, "I")
    data = values.astype("<f4" if kind == "F" else "<u2").tobytes()
    told = {
        "$MODE": "L",
        "$DATATYPE": kind,
        "$BYTEORD": "1,2,3,4",
        "$PAR": str(len(channels)),
        "$TOT": str(len(values) if events is None else events),
        "$NEXTDATA": "0",
    }
    for at, (detector, marker) in enumerate(channels, 1):
        told |= {f"$P{at}N": detector, f"$P{at}B": str(bits), f"$P{at}E": "0,0", f"$P{at}R": "262144" if kind == "F" else "1024"}
        if marker:
            told[f"$P{at}S"] = marker
    told |= names or {}
    told |= {"$BEGINDATA": str(start), "$ENDDATA": str(start + len(data) - 1)}
    text = ("|" + "|".join(f"{name}|{value}" for name, value in told.items()) + "|").encode()
    # The head has 8 digits for a place. A larger one is only in the text, and the head then has 0.
    places = (start, start + len(data) - 1) if start + len(data) <= 10**8 else (0, 0)
    head = f"{version}    {58:>8}{58 + len(text) - 1:>8}{places[0]:>8}{places[1]:>8}{0:>8}{0:>8}".encode()
    return (head + text).ljust(start) + data


def spillover(matrix: Array = SPILLOVER, names: Sequence[str] = ("FITC-A", "PE-A")) -> str:
    return ",".join([str(len(names)), *names, *(str(number) for number in matrix.ravel())])


class Tube:
    def __init__(self, reader: Reader, host: Host, folder: Path) -> None:
        self.reader, self.host, self.path = reader, host, folder / "tube.fcs"

    def read(self, kind: str, **asked: Any) -> Answer:
        return self.reader.read(self.host.grant(self.path.name), kind, **asked)

    def values(self, column: str, **asked: Any) -> Array:
        answer = self.read("column", column=column, **asked)
        assert answer.status == 200, answer.json
        return answer.arrays["values"]


@pytest.fixture
def tube(reader: Reader, host: Host, files: Path) -> Iterator[Tube]:
    made = Tube(reader, host, files)
    yield made
    made.path.unlink(missing_ok=True)


def test_a_panel(tube: Tube) -> None:
    tube.path.write_bytes(fcs())
    before = tube.reader.next_line()
    facts = tube.read("facts").json
    assert tube.reader.line(before)["format"] == "fcs"
    assert (facts["viewer"], facts["cells"], facts["features"], facts["featureParts"], facts["index"]) == ("cells", EVENTS, 0, 0, None)
    assert facts["maps"] == [{"name": "FSC-A / SSC-A", "axes": {"x": "FSC-A", "y": "SSC-A"}}]
    assert facts["columns"] == [
        {"name": "Time", "kind": "values"},
        {"name": "FSC-A", "kind": "values"},
        {"name": "SSC-A", "kind": "values"},
        {"name": "CD20 (FITC-A)", "kind": "values", "cofactor": 150},
        {"name": "CD10 (PE-A)", "kind": "values", "cofactor": 150},
    ]
    for at, column in enumerate(facts["columns"]):
        np.testing.assert_array_equal(tube.values(column["name"]), STORED[:, at])


def test_two_channels_against_each_other(tube: Tube) -> None:
    tube.path.write_bytes(fcs())
    region = {"map": "FSC-A / SSC-A", "x": [50_000, 200_000], "y": [50_000, 200_000]}
    for asked in ({"limit": 100}, {"limit": 100, "region": region}):
        shown = tube.read("map", map="FSC-A / SSC-A", **asked).arrays
        # The time is the number of the event.
        events = tube.values("Time", **asked).astype(int)
        assert len(events) == 100
        np.testing.assert_array_equal(shown["x"], STORED[events, 1])
        np.testing.assert_array_equal(tube.values("CD10 (PE-A)", **asked), STORED[events, 4])


def test_a_question_about_a_gate(tube: Tube) -> None:
    tube.path.write_bytes(fcs())
    sides = {side: {"column": name, "from": 50_000, "to": 200_000} for side, name in (("x", "FSC-A"), ("y", "SSC-A"))}
    gate = {"kind": "region", "region": {"kind": "box", **sides}, "exclude": False}
    answer = tube.read("aggregate", table=None, by=None, measures=["CD20 (FITC-A)"], filters=[gate], part=0).json
    inside = ((STORED[:, 1:3] >= 50_000) & (STORED[:, 1:3] <= 200_000)).all(axis=1)

    assert answer["matching"] == inside.sum()
    np.testing.assert_allclose(answer["groups"][0]["measures"][0]["sum"], STORED[inside, 3].sum(dtype="f8"), rtol=1e-6)


@pytest.mark.parametrize("name", ["$SPILLOVER", "SPILL", "spillover"])
def test_the_spillover_goes_away(tube: Tube, name: str) -> None:
    true = STORED.astype("f8")
    mixed = true.copy()
    mixed[:, 3:] = true[:, 3:] @ SPILLOVER
    tube.path.write_bytes(fcs(mixed.astype("f4"), names={name: spillover()}))
    np.testing.assert_allclose(tube.values("CD20 (FITC-A)"), true[:, 3], atol=1e-2)
    np.testing.assert_allclose(tube.values("CD10 (PE-A)"), true[:, 4], atol=1e-2)
    np.testing.assert_array_equal(tube.values("FSC-A"), STORED[:, 1])


@pytest.mark.parametrize(
    ("channels", "matrix"),
    [
        # Another program compensated these values.
        ([*CHANNELS[:3], ("Comp-FITC-A", "CD20"), ("Comp-PE-A", "CD10")], spillover()),
        # Nobody made a matrix.
        (CHANNELS, "2,FITC-A,PE-A"),
        (CHANNELS, spillover(np.eye(2))),
    ],
)
def test_values_with_no_spillover(tube: Tube, channels: Sequence[tuple[str, str]], matrix: str) -> None:
    tube.path.write_bytes(fcs(channels=channels, names={"SPILL": matrix}))
    name = tube.read("facts").json["columns"][3]["name"]
    np.testing.assert_array_equal(tube.values(name), STORED[:, 3])


@pytest.mark.parametrize(
    "matrix",
    [
        spillover(names=("FITC-A", "APC-A")),
        spillover(names=("FITC-A", "FITC-A")),
        spillover() + ",1",
        spillover(np.ones((2, 2))),
        spillover(np.array([[1, np.nan], [0, 1]])),
        "many,FITC-A",
    ],
)
def test_a_matrix_that_no_read_can_use(tube: Tube, matrix: str) -> None:
    tube.path.write_bytes(fcs(names={"SPILL": matrix}))
    assert tube.read("facts").refusal == UNSUPPORTED


def test_a_missing_value_stays_in_its_channel(tube: Tube) -> None:
    values = STORED.copy()
    values[7, 1] = np.nan
    tube.path.write_bytes(fcs(values, names={"SPILL": spillover()}))
    assert np.isfinite(tube.values("CD20 (FITC-A)")).all()
    assert np.flatnonzero(np.isnan(tube.values("FSC-A"))).tolist() == [7]


def test_a_missing_value_stays_in_the_channels_that_it_goes_into(tube: Tube) -> None:
    """The matrix has all channels, and the forward scatter goes into no other one."""
    values = STORED.copy()
    values[7, 1] = np.nan
    whole = np.eye(5)
    whole[3:, 3:] = SPILLOVER
    tube.path.write_bytes(fcs(values, names={"SPILL": spillover(whole, [detector for detector, _ in CHANNELS])}))
    assert np.isfinite(tube.values("CD20 (FITC-A)")).all()
    assert np.flatnonzero(np.isnan(tube.values("FSC-A"))).tolist() == [7]


def test_a_matrix_for_two_channels_with_one_name(tube: Tube) -> None:
    channels = [*CHANNELS[:3], ("FITC-A", "CD20"), ("FITC-A", "CD10")]
    tube.path.write_bytes(fcs(channels=channels, names={"SPILL": spillover(np.array([[1, 0.1], [0.1, 1]]), ("FITC-A", "SSC-A"))}))
    assert tube.read("facts").refusal == UNSUPPORTED


def test_too_many_channels(tube: Tube) -> None:
    channels = [(f"D{at}", "") for at in range(2_000)]
    tube.path.write_bytes(fcs(np.zeros((1, 2_000), "f4"), channels, start=1 << 17))
    assert tube.read("facts").refusal == (422, "too-large")


def test_the_logarithm_of_an_old_instrument(tube: Tube) -> None:
    steps = np.column_stack([np.linspace(0, 1023, EVENTS).astype("u2")] * 3)
    channels = [("FSC-H", ""), ("SSC-H", ""), ("FL1-H", "CD4")]
    tube.path.write_bytes(fcs(steps, channels, version="FCS2.0", names={"$P3E": "4,1", "$P2E": "4,0"}))
    np.testing.assert_array_equal(tube.values("FSC-H"), steps[:, 0])
    expected = 10 ** (4 * steps[:, 2] / 1024)
    np.testing.assert_allclose(tube.values("CD4 (FL1-H)"), expected, rtol=1e-6)
    # An offset of 0 means 1.
    np.testing.assert_allclose(tube.values("SSC-H"), expected, rtol=1e-6)
    assert (expected[0], expected[-1] < 10_000) == (1, True)


def test_a_logarithm_with_no_range(tube: Tube) -> None:
    tube.path.write_bytes(fcs(names={"$P4E": "4,1", "$P4R": "0"}))
    assert tube.read("facts").refusal == UNSUPPORTED


def test_a_mass_cytometer(tube: Tube) -> None:
    channels = [
        ("Time", "Time"),
        ("Event_length", "Event_length"),
        ("Y89Di", "89Y_CD45"),
        ("Nd142Di", "142Nd_CD19"),
        ("Nd142Di", "142Nd_CD19"),
    ]
    tube.path.write_bytes(fcs(channels=channels, names={"$CYT": "DVSSCIENCES-CYTOF-1.7.0"}))
    facts = tube.read("facts").json
    names = ["89Y_CD45 (Y89Di)", "142Nd_CD19 (Nd142Di)", "142Nd_CD19 (Nd142Di) (2)"]
    assert facts["columns"][2:] == [{"name": name, "kind": "values", "cofactor": 5} for name in names]
    assert facts["maps"][0]["axes"] == {"x": names[0], "y": names[1]}
    np.testing.assert_array_equal(tube.values(names[2]), STORED[:, 4])


def test_one_channel(tube: Tube) -> None:
    tube.path.write_bytes(fcs(STORED[:, :1], [("FL1", "")]))
    facts = tube.read("facts").json
    assert (facts["maps"], len(facts["columns"])) == ([], 1)


def test_more_events_than_one_piece(tube: Tube) -> None:
    """The reader takes 32 MiB of values at a time. The head of a file of this size has no place of the events."""
    values = np.random.default_rng(0).uniform(0, 1_000, (5_100_000, 5)).astype("f4")
    tube.path.write_bytes(fcs(values, names={"SPILL": spillover()}))
    expected = values[:, 3:].astype("f8") @ np.linalg.inv(SPILLOVER)
    np.testing.assert_allclose(tube.values("CD10 (PE-A)", limit=500_000), expected[np.arange(500_000) * 51 // 5, 1], rtol=1e-4, atol=1e-2)


@pytest.mark.parametrize(
    "data",
    [
        fcs()[:-400],
        fcs()[:1_000],
        fcs()[:3],
        fcs(events=EVENTS + 1),
        fcs(events=1 << 40),
        fcs(version="FCS1.0"),
        fcs(version="FCS4.0"),
        fcs(names={"$MODE": "C"}),
        fcs(names={"$P1B": "11", "$DATATYPE": "I"}),
    ],
)
def test_a_file_that_the_reader_cannot_decode(tube: Tube, data: bytes) -> None:
    tube.path.write_bytes(data)
    for asked in ({"kind": "facts"}, {"kind": "column", "column": "FSC-A"}, {"kind": "map", "map": "FSC-A / SSC-A"}):
        assert tube.read(**asked).refusal == UNSUPPORTED
