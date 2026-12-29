"""The events of a cytometer (FCS) as cells, with a column for each channel. OpenReadout decodes the stored numbers, and this module makes
the values that a person compares: linear ones, without the spillover of one channel into another one."""

from collections.abc import Sequence
from functools import partial
from typing import IO, Any, NamedTuple, cast

import numpy as np
import openreadout

from data_reader.cells import Column, Part, Study
from data_reader.errors import ReadError
from data_reader.hdf5 import Array
from data_reader.limits import MIB, READ_BYTES
from data_reader.remote import Remote

FORMAT = "fcs"
_FIRST = b"FCS"
_PIECE_BYTES = 32 * MIB
# The instruments have fewer than 200.
_MOST_CHANNELS = 1_000
# The usual scales of the two kinds of instruments: a dye that shines, and a mass.
_COFACTORS = {"fluorescence": 150, "mass": 5}
_SPILLOVER = ("$SPILLOVER", "SPILLOVER", "SPILL")


class _Channel(NamedTuple):
    # The name of the detector, and the one of the column.
    detector: str
    name: str
    kind: str
    # The decades and the offset of a logarithm, and the count of its steps. None: the numbers are linear.
    logarithm: tuple[float, float, float] | None


def is_fcs(first: bytes) -> bool:
    return first.startswith(_FIRST)


def opened(remote: Remote) -> Study:
    # The library needs only `read`, `seek`, and `tell`, and it takes the format from the content.
    file = openreadout.open(cast(IO[bytes], remote), name="events")
    # A file with histograms has no table.
    if file.format != FORMAT or not file.tables:
        raise ReadError("unsupported", "layout")
    events = _Events(file)
    part = Part(
        count=events.count,
        columns={
            channel.name: Column(lambda: "values", partial(events.column, at), _COFACTORS.get(channel.kind))
            for at, channel in enumerate(events.channels)
        },
    )
    if pair := _pair(events.channels):
        names = (events.channels[pair[0]].name, events.channels[pair[1]].name)
        title = " / ".join(names)
        part.maps, part.axes = {title: lambda: events.values(pair)}, {title: names}
    return Study(FORMAT, part.count, [part])


class _Events:
    def __init__(self, file: Any) -> None:
        self._file = file
        told = file.tables[0]
        self.count: int = told["row_count"]
        if len(told["columns"]) > _MOST_CHANNELS:
            raise ReadError("too-large", "address_space")
        self.channels = _channels(told["columns"])
        # The library reads only what a caller asks for. The last event is there when no other one is missing.
        if self.count:
            file.read_table(0, self.count - 1, 1)
        self._weights = _compensation(file.vendor["data_sets"][0]["text"], [channel.detector for channel in self.channels])

    def column(self, at: int) -> Array:
        values: Array = self.values((at,))[:, 0]
        return values

    def values(self, wanted: Sequence[int]) -> Array:
        """The values of some channels for each event. The file has the channels of an event together, thus this reads all of it."""
        if (needed := 4 * len(wanted) * self.count) > READ_BYTES:
            raise ReadError("too-large", "address_space", needed=needed)
        out = np.empty((self.count, len(wanted)), "f4")
        rows = max(1, _PIECE_BYTES // (8 * len(self.channels)))
        for first in range(0, self.count, rows):
            stored = self._file.read_table(0, first, min(rows, self.count - first))
            for at, channel in enumerate(self.channels):
                if channel.logarithm:
                    decades, offset, steps = channel.logarithm
                    stored[:, at] = offset * 10 ** (decades * stored[:, at] / steps)
            for place, at in enumerate(wanted):
                sources, weights = self._weights.get(at, ([at], None))
                out[first : first + len(stored), place] = stored[:, at] if weights is None else stored[:, sources] @ weights
        return out


def _channels(columns: Sequence[dict[str, Any]]) -> list[_Channel]:
    found: list[_Channel] = []
    taken: set[str] = set()
    for column in columns:
        detector, label, extra = column["name"], (column.get("label") or "").strip(), column["extra"]
        name = plain = f"{label} ({detector})" if label and label != detector else detector
        number = 2
        while name in taken:
            name, number = f"{plain} ({number})", number + 1
        taken.add(name)
        found.append(_Channel(detector, name, extra.get("channel_kind", ""), _logarithm(extra)))
    return found


def _logarithm(extra: dict[str, Any]) -> tuple[float, float, float] | None:
    told = extra.get("amplification")
    if not told or not told["decades"]:
        return None
    try:
        steps = float(extra["range_keyword"])
    except (KeyError, ValueError):
        steps = 0
    if not (told["decades"] > 0 and 0 < steps < float("inf")):
        raise ReadError("unsupported", "layout")
    # The standard does not permit an offset of 0, and old instruments write it for 1.
    return told["decades"], told["offset"] or 1, steps


def _compensation(names: dict[str, str], detectors: Sequence[str]) -> dict[int, tuple[list[int], Array]]:
    """For each channel with spillover, the stored channels that its value comes from, and their weights."""
    named = {name.upper(): value for name, value in names.items()}
    text = next((named[name] for name in _SPILLOVER if named.get(name, "").strip()), None)
    if text is None:
        return {}
    count, *rest = (part.strip() for part in text.split(","))
    size = int(count)
    inside, numbers = rest[:size], rest[size:]
    held = [name for name in inside if name in detectors]
    # Some instruments write the names of a matrix that nobody made. The matrix of an instrument also stays in a file whose channels another
    # program compensated, and gave other names.
    if not numbers or not held:
        return {}
    if len(held) != size or len(numbers) != size * size or any(detectors.count(name) != 1 or inside.count(name) != 1 for name in held):
        raise ReadError("unsupported", "layout")
    spillover = np.array([float(number) for number in numbers]).reshape(size, size)
    if np.array_equal(spillover, np.eye(size)):
        return {}
    try:
        inverse = np.linalg.inv(spillover)
    except np.linalg.LinAlgError:
        raise ReadError("unsupported", "layout") from None
    if not np.isfinite(inverse).all():
        raise ReadError("unsupported", "layout")
    places = np.array([detectors.index(name) for name in held])
    # A missing value stays missing with a weight of 0 too, thus a channel takes only the ones that go into it.
    return {int(place): (places[weights != 0].tolist(), weights[weights != 0]) for place, weights in zip(places, inverse.T, strict=True)}


def _pair(channels: Sequence[_Channel]) -> tuple[int, int] | None:
    """The channels of the map: the forward against the side scatter, or else the first two that are not the time."""

    def first(word: str) -> int | None:
        scatter = [at for at, channel in enumerate(channels) if channel.kind == "scatter" and word in channel.detector.casefold()]
        # The area is the usual one of the area, the height, and the width.
        return next((at for at in scatter if channels[at].detector.casefold().endswith("-a")), next(iter(scatter), None))

    forward, side = first("fs"), first("ss")
    if forward is not None and side is not None and forward != side:
        return forward, side
    markers = [at for at, channel in enumerate(channels) if channel.kind in _COFACTORS]
    others = markers if len(markers) > 1 else [at for at, channel in enumerate(channels) if channel.kind != "time"]
    return (others[0], others[1]) if len(others) > 1 else None
