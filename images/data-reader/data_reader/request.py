"""The request of a read, checked one time at the entry. Code past this module trusts it."""

import json
import math
from dataclasses import dataclass
from typing import Any, Literal, NoReturn

from data_reader.errors import ReadError
from data_reader.limits import CELLS, FEATURE_TEXT, LEVELS, PARTS, ROWS_CELLS, SCANS, TILES

# The largest integer that each program that reads JSON has.
_LARGEST = (1 << 53) - 1

Kind = Literal["facts", "map", "column", "feature", "features", "rows", "tiles", "scans", "spectrum", "ion"]


@dataclass(frozen=True)
class Region:
    map: str
    x: tuple[float, float]
    y: tuple[float, float]


@dataclass(frozen=True)
class Read:
    kind: Kind
    limit: int
    region: Region | None = None
    # The name of the map, the column, the feature, the table, or the image, or the text of the search.
    name: str = ""
    part: int = 0
    # A read of rows: the places of the columns, the first row, and the count of the rows. A read of scans has the last two.
    columns: tuple[int, ...] = ()
    first: int = 0
    count: int = 0
    # A read of a spectrum: the place of the scan. The range of m/z is also for an ion.
    scan: int = 0
    mz: tuple[float, float] | None = None
    # A read of tiles: the level, the plane, the time, the places of the channels, and the column and the row of each tile. An ion has the
    # level too.
    level: int = 0
    plane: int = 0
    time: int = 0
    channels: tuple[int, ...] = ()
    places: tuple[tuple[int, int], ...] = ()


def parse(body: bytes) -> tuple[str, Read]:
    """The grant and the read of a request."""
    try:
        request = json.loads(body, parse_constant=_refuse)
    except (ValueError, RecursionError):
        raise ReadError("bad_request", "form") from None
    fields = _fields(request, {"limit", "read"}, {"grant", "region"})
    limit = _integer(fields["limit"], 1, CELLS)
    region = _region(fields["region"]) if "region" in fields else None
    if not isinstance(fields["read"], dict):
        _refuse()
    match fields["read"].get("kind"):
        case "facts":
            _fields(fields["read"], {"kind"})
            read = Read("facts", limit, region)
        case "map":
            read = Read("map", limit, region, _text(_fields(fields["read"], {"kind", "map"})["map"]))
        case "column":
            read = Read("column", limit, region, _text(_fields(fields["read"], {"kind", "column"})["column"]))
        case "feature":
            asked = _fields(fields["read"], {"kind", "feature", "part"})
            read = Read("feature", limit, region, _text(asked["feature"]), _integer(asked["part"], 0, PARTS - 1))
        case "features":
            text = _text(_fields(fields["read"], {"kind", "text"})["text"])
            if not 1 <= len(text) <= FEATURE_TEXT:
                _refuse()
            read = Read("features", limit, region, text)
        case "rows":
            asked = _fields(fields["read"], {"kind", "table", "columns", "from", "count"})
            columns = _different(_list(asked["columns"], 1, ROWS_CELLS))
            first, count = _integer(asked["from"], 0, _LARGEST), _integer(asked["count"], 1, ROWS_CELLS // len(columns))
            read = Read("rows", limit, region, _text(asked["table"]), columns=columns, first=first, count=count)
        case "tiles":
            asked = _fields(fields["read"], {"kind", "image", "level", "plane", "time", "channels", "tiles"})
            pairs = [_list(pair, 2, 2) for pair in _list(asked["tiles"], 1, TILES)]
            read = Read(
                "tiles",
                limit,
                region,
                _text(asked["image"]),
                level=_integer(asked["level"], 0, _LARGEST),
                plane=_integer(asked["plane"], 0, _LARGEST),
                time=_integer(asked["time"], 0, _LARGEST),
                channels=_different(_list(asked["channels"], 0, TILES)),
                places=tuple((_integer(column, 0, _LARGEST), _integer(row, 0, _LARGEST)) for column, row in pairs),
            )
        case "scans":
            asked = _fields(fields["read"], {"kind", "from", "count"})
            read = Read("scans", limit, region, first=_integer(asked["from"], 0, _LARGEST), count=_integer(asked["count"], 1, SCANS))
        case "spectrum":
            asked = _fields(fields["read"], {"kind", "scan", "mz"})
            mz = None if asked["mz"] is None else _edges(asked["mz"])
            read = Read("spectrum", limit, region, scan=_integer(asked["scan"], 0, _LARGEST), mz=mz)
        case "ion":
            asked = _fields(fields["read"], {"kind", "mz", "level"})
            read = Read("ion", limit, region, mz=_edges(asked["mz"]), level=_integer(asked["level"], 1, LEVELS))
        case _:
            _refuse()
    if "grant" not in fields:
        raise ReadError("grant_invalid", "token")
    return _text(fields["grant"]), read


def _refuse(_: object = None) -> NoReturn:
    raise ReadError("bad_request", "form")


def _fields(value: Any, needed: set[str], optional: frozenset[str] | set[str] = frozenset()) -> dict[str, Any]:
    if not isinstance(value, dict) or not needed <= value.keys() <= needed | optional:
        _refuse()
    return value


def _text(value: Any) -> str:
    return value if isinstance(value, str) else _refuse()


def _integer(value: Any, least: int, most: int) -> int:
    # In Python, True is an integer too.
    return value if type(value) is int and least <= value <= most else _refuse()


def _list(value: Any, least: int, most: int) -> list[Any]:
    return value if isinstance(value, list) and least <= len(value) <= most else _refuse()


def _different(values: list[Any]) -> tuple[int, ...]:
    """Places from 0, each one time."""
    places = tuple(_integer(at, 0, _LARGEST) for at in values)
    return places if len(set(places)) == len(places) else _refuse()


def _region(value: Any) -> Region:
    fields = _fields(value, {"map", "x", "y"})
    return Region(_text(fields["map"]), _edges(fields["x"]), _edges(fields["y"]))


def _edges(value: Any) -> tuple[float, float]:
    if not isinstance(value, list) or len(value) != 2 or not all(type(edge) in (int, float) for edge in value):
        _refuse()
    try:
        low, high = float(value[0]), float(value[1])
    except OverflowError:
        _refuse()
    return (low, high) if math.isfinite(low) and math.isfinite(high) else _refuse()
