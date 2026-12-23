"""The request of a read, checked one time at the entry. Code past this module trusts it."""

import json
import math
from dataclasses import dataclass
from typing import Any, Literal, NoReturn

from data_reader.errors import ReadError
from data_reader.limits import CELLS, FEATURE_TEXT, PARTS

Kind = Literal["facts", "map", "column", "feature", "features"]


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
    # The name of the map, the column, or the feature, or the text of the search.
    name: str = ""
    part: int = 0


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
