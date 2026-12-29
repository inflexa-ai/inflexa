"""The request of a read, checked one time at the entry. Code past this module trusts it."""

import json
import math
import re
from dataclasses import dataclass
from typing import Any, Literal, NoReturn, get_args

from data_reader.errors import ReadError
from data_reader.limits import (
    ALTERED_GENES,
    CELLS,
    CONTACT_PAIRS,
    CORNERS,
    FEATURE_TEXT,
    FILTERS,
    GENOME_BASES,
    GENOME_PLACES,
    GENOTYPES,
    LEVELS,
    LIGHTS,
    MEASURES,
    PARTS,
    ROWS_CELLS,
    SAMPLE_TRACKS,
    SCANS,
    SET_VALUES,
    TILES,
    TRACES,
    VARIANTS,
    VOLUME_LABELS,
    WINDOWS,
)

_COLOR = re.compile(r"#[0-9a-f]{6}")
# The largest integer that each program that reads JSON has.
_LARGEST = (1 << 53) - 1

Kind = Literal[
    "facts",
    "map",
    "column",
    "feature",
    "features",
    "rows",
    "tiles",
    "scans",
    "spectrum",
    "ion",
    "contacts",
    "aggregate",
    "alterations",
    "trace",
    "pairs",
    "coverage",
    "variants",
    "volume",
    "measure",
    "picture",
    "slice",
]
NumberTest = Literal[
    "equals", "notEqual", "lessThan", "lessThanOrEqual", "greaterThan", "greaterThanOrEqual", "absGreaterThan", "absLessThan"
]
TextTest = Literal["contains", "notContains", "equals", "notEqual", "startsWith", "endsWith"]
Corner = tuple[float, float]
Point = tuple[float, float, float]
Plane = Literal["axial", "coronal", "sagittal"]


@dataclass(frozen=True)
class Region:
    map: str
    x: tuple[float, float]
    y: tuple[float, float]


@dataclass(frozen=True)
class Shape:
    """A rectangle with its edges, or a free shape."""

    # The two ends of the rectangle, or the corners.
    corners: tuple[Corner, ...]
    is_box: bool


@dataclass(frozen=True)
class InRegion:
    """The cells inside of a shape on a map."""

    map: str
    shape: Shape


@dataclass(frozen=True)
class Axis:
    """A column or a feature as an axis. A logarithm draws a 0 at the place of `zero`, and nowhere without it."""

    column: str
    log: bool = False
    zero: float | None = None


@dataclass(frozen=True)
class InPlane:
    """The entries inside of a shape on two columns or features, for example a gate of a cytometer. The shape has the numbers of the two
    columns, and the line between two corners is straight on the axes."""

    x: Axis
    y: Axis
    shape: Shape


@dataclass(frozen=True)
class InSet:
    values: tuple[str, ...]


@dataclass(frozen=True)
class InRange:
    low: float
    high: float


@dataclass(frozen=True)
class NumberIs:
    test: NumberTest
    value: float


@dataclass(frozen=True)
class TextIs:
    test: TextTest
    value: str


@dataclass(frozen=True)
class IsBlank:
    pass


@dataclass(frozen=True)
class OfColumn:
    """A condition of one column or feature. With a group, only the cells of that group can pass, and None is the cells with no group."""

    column: str
    condition: InSet | InRange | NumberIs | TextIs | IsBlank
    group: tuple[str, str | None] | None = None


@dataclass(frozen=True)
class Filter:
    rule: InRegion | InPlane | OfColumn
    # Whether the filter takes out the cells that pass, in place of the others.
    exclude: bool


@dataclass(frozen=True)
class Alterations:
    """The columns of a table with one alteration in each row, and the genes to draw. A class is what an alteration is."""

    sample: str
    gene: str
    value: str
    # The columns with one value for each sample.
    tracks: tuple[str, ...]
    # None: the ones with the most altered samples, at most `most` of them.
    genes: tuple[str, ...] | None
    most: int


@dataclass(frozen=True)
class Trace:
    """How some ranges of m/z change over a run: the scans to take, and into how many equal windows of time they go."""

    ranges: tuple[tuple[float, float], ...]
    level: int
    # In seconds. None: the whole run.
    time: tuple[float, float] | None
    # The m/z that the instrument selected for a scan of fragments. None: each one.
    precursor: tuple[float, float] | None
    windows: int


@dataclass(frozen=True)
class Pairs:
    """Parts of a map of contacts: the bins of the columns and of the rows of each one."""

    resolution: int
    parts: tuple[tuple[tuple[int, int], tuple[int, int]], ...]


@dataclass(frozen=True)
class Place:
    """Some bases of a sequence of a genome. They count from 1, and both ends are in it."""

    sequence: str
    first: int
    last: int


@dataclass(frozen=True)
class Coverage:
    places: tuple[Place, ...]
    # The least mapping quality of a read, and the reads that are enough for a base.
    quality: int
    depth: int


@dataclass(frozen=True)
class Variants:
    places: tuple[Place, ...]
    # The samples with a genotype for each variant. None of them: the first ones of the file.
    samples: tuple[str, ...]


@dataclass(frozen=True)
class InVolume:
    """The voxels to measure: the ones in a shape on some slices, or the ones of a mask, which is the last file of the grant. With neither,
    the answer has only what the volume is."""

    has_mask: bool

    # The corners, and a point on the last slice, in mm of the patient: to the right, to the front, and to the head.
    corners: tuple[Point, ...] | None
    through: Point | None
    plane: Plane
    by: Literal["label", "piece"]
    # The labels of the mask. None of them: each one.
    labels: tuple[int, ...]


@dataclass(frozen=True)
class ObjectsOf:
    """The separate objects of a channel: their range of widths in pixels of the full image, and whether they are darker than the ground."""

    channel: int
    width: tuple[float, float]
    dark: bool


@dataclass(frozen=True)
class InImage:
    """The part of an image to measure: a shape in pixels of the full image, or the rest of the image, and the objects to find in it."""

    shape: Shape
    exclude: bool
    objects: ObjectsOf | None


@dataclass(frozen=True)
class Light:
    """A channel as a picture draws it."""

    channel: int
    color: tuple[int, int, int]
    # The values that draw as black and in the full color. None: from the smallest level.
    range: tuple[float, float] | None
    # Whether it gives way to the light of the other ones, as a stain of the nuclei.
    is_ground: bool


@dataclass(frozen=True)
class InPicture:
    """The part of an image in one picture, in pixels of the full image, or None for the whole image. An image of colors has no lights."""

    box: tuple[tuple[float, float], tuple[float, float]] | None
    lights: tuple[Light, ...]


@dataclass(frozen=True)
class InSlice:
    plane: Plane
    # The number of the slice from the left, the back, or the feet of the patient, or a point on it. None: the middle one.
    at: int | Point | None
    window: tuple[float, float] | None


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
    # level too, and a part of a map of contacts has its resolution there.
    level: int = 0
    plane: int = 0
    time: int = 0
    channels: tuple[int, ...] = ()
    places: tuple[tuple[int, int], ...] = ()
    # An answer over groups: the table, or None for the cells of a study, the column of the groups, the columns of numbers and the features
    # to measure, and what each row must pass.
    table: str | None = None
    by: str | None = None
    measures: tuple[str, ...] = ()
    filters: tuple[Filter, ...] = ()
    # A part of a map of contacts: the bins of the columns and of the rows, and whether the values have the weights.
    x: tuple[int, int] = (0, 0)
    y: tuple[int, int] = (0, 0)
    balanced: bool = False
    # What a read of numbers alone is about.
    about: Alterations | Trace | Pairs | Coverage | Variants | InVolume | InImage | InPicture | InSlice | None = None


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
        case "aggregate":
            asked = _fields(fields["read"], {"kind", "table", "by", "measures", "filters", "part"})
            measures = tuple(_text(name) for name in _list(asked["measures"], 0, MEASURES))
            if len(set(measures)) != len(measures):
                _refuse()
            read = Read(
                "aggregate",
                limit,
                region,
                part=_integer(asked["part"], 0, PARTS - 1),
                table=None if asked["table"] is None else _text(asked["table"]),
                by=None if asked["by"] is None else _text(asked["by"]),
                measures=measures,
                filters=tuple(_filter(one) for one in _list(asked["filters"], 0, FILTERS)),
            )
        case "alterations":
            asked = _fields(fields["read"], {"kind", "table", "sample", "gene", "value", "tracks", "genes", "most", "filters"})
            genes = None if asked["genes"] is None else tuple(_text(name) for name in _list(asked["genes"], 1, ALTERED_GENES))
            if genes and (len(set(genes)) != len(genes) or "" in genes):
                _refuse()
            tracks = tuple(_text(name) for name in _list(asked["tracks"], 0, SAMPLE_TRACKS))
            sample, gene, value = (_text(asked[name]) for name in ("sample", "gene", "value"))
            read = Read(
                "alterations",
                limit,
                region,
                table=_text(asked["table"]),
                filters=tuple(_filter(one) for one in _list(asked["filters"], 0, FILTERS)),
                about=Alterations(sample, gene, value, tracks, genes, _integer(asked["most"], 1, ALTERED_GENES)),
            )
        case "contacts":
            asked = _fields(fields["read"], {"kind", "resolution", "x", "y", "balanced"})
            if not isinstance(asked["balanced"], bool):
                _refuse()
            place = _integer(asked["resolution"], 0, _LARGEST)
            read = Read("contacts", limit, region, level=place, x=_bins(asked["x"]), y=_bins(asked["y"]), balanced=asked["balanced"])
        case "trace":
            asked = _fields(fields["read"], {"kind", "ranges", "level", "time", "precursor", "windows"})
            time, precursor = (None if asked[name] is None else _rising(*_list(asked[name], 2, 2)) for name in ("time", "precursor"))
            ranges = tuple(_rising(*_list(one, 2, 2)) for one in _list(asked["ranges"], 0, TRACES))
            windows = _integer(asked["windows"], 1, WINDOWS)
            read = Read("trace", limit, region, about=Trace(ranges, _integer(asked["level"], 0, LEVELS), time, precursor, windows))
        case "pairs":
            asked = _fields(fields["read"], {"kind", "resolution", "parts"})
            told = [_fields(one, {"x", "y"}) for one in _list(asked["parts"], 1, CONTACT_PAIRS)]
            both = tuple((_bins(one["x"]), _bins(one["y"])) for one in told)
            read = Read("pairs", limit, region, about=Pairs(_integer(asked["resolution"], 0, _LARGEST), both))
        case "coverage":
            asked = _fields(fields["read"], {"kind", "places", "quality", "depth"})
            quality, depth = _integer(asked["quality"], 0, 255), _integer(asked["depth"], 1, 1_000_000)
            places = _places(asked["places"])
            if (bases := sum(one.last - one.first + 1 for one in places)) > GENOME_BASES:
                raise ReadError("too-large", "address_space", needed=4 * bases)
            read = Read("coverage", limit, region, about=Coverage(places, quality, depth))
        case "variants":
            asked = _fields(fields["read"], {"kind", "places", "samples"})
            samples = tuple(_text(name) for name in _list(asked["samples"], 0, GENOTYPES))
            read = Read("variants", min(limit, VARIANTS), region, about=Variants(_places(asked["places"]), samples))
        case "volume":
            asked = _fields(fields["read"], {"kind", "mask", "shape", "by", "labels"})
            shape = None if asked["shape"] is None else _fields(asked["shape"], {"plane", "corners", "through"})
            has_mask, corners, through = _flag(asked["mask"]), None, None
            if has_mask and shape:
                _refuse()
            plane: Plane = "axial"
            if shape:
                corners = tuple(_point(corner) for corner in _list(shape["corners"], 3, CORNERS))
                through = None if shape["through"] is None else _point(shape["through"])
                plane = _one_of(Plane, shape["plane"])
            by = _one_of(Literal["label", "piece"], asked["by"])
            labels = tuple(_integer(one, 1, 65_535) for one in _list(asked["labels"], 0, VOLUME_LABELS))
            read = Read("volume", limit, region, about=InVolume(has_mask, corners, through, plane, by, labels))
        case "measure":
            asked = _fields(fields["read"], {"kind", "image", "plane", "time", "channels", "shape", "exclude", "objects", "part"})
            read = Read(
                "measure",
                limit,
                region,
                _text(asked["image"]),
                part=_integer(asked["part"], 0, _LARGEST),
                plane=_integer(asked["plane"], 0, _LARGEST),
                time=_integer(asked["time"], 0, _LARGEST),
                channels=_different(_list(asked["channels"], 1, MEASURES)),
                about=InImage(
                    _shape(asked["shape"]), _flag(asked["exclude"]), None if asked["objects"] is None else _objects(asked["objects"])
                ),
            )
        case "picture":
            asked = _fields(fields["read"], {"kind", "image", "plane", "time", "box", "channels"})
            box = None if asked["box"] is None else _fields(asked["box"], {"x", "y"})
            read = Read(
                "picture",
                limit,
                region,
                _text(asked["image"]),
                plane=_integer(asked["plane"], 0, _LARGEST),
                time=_integer(asked["time"], 0, _LARGEST),
                about=InPicture(None if box is None else (_wide(box["x"]), _wide(box["y"])), _lights(asked["channels"])),
            )
        case "slice":
            asked = _fields(fields["read"], {"kind", "plane", "at", "window"})
            at = asked["at"]
            spot = None if at is None else _point(at) if isinstance(at, list) else _integer(at, 0, _LARGEST)
            window = None if asked["window"] is None else _wide(asked["window"])
            read = Read("slice", limit, region, about=InSlice(_one_of(Plane, asked["plane"]), spot, window))
        case _:
            _refuse()
    if "grant" not in fields:
        raise ReadError("grant_invalid", "token")
    return _text(fields["grant"]), read


def _filter(value: Any) -> Filter:
    """One filter of a view of cells, in the words of the view. A filter that the reader does not know is refused, because an answer without
    it would be wrong."""
    kind = value.get("kind") if isinstance(value, dict) else None
    match kind:
        case "region" if "map" not in value:
            told = _fields(value, {"kind", "region", "exclude"})
            return Filter(_in_plane(told["region"]), _flag(told["exclude"]))
        case "region":
            told = _fields(value, {"kind", "map", "region", "exclude"})
            return Filter(InRegion(_text(told["map"]), _shape(told["region"])), _flag(told["exclude"]))
        case "set":
            told = _fields(value, {"kind", "column", "values", "exclude"}, {"group"})
            values = tuple(_text(one) for one in _list(told["values"], 1, SET_VALUES))
            return Filter(OfColumn(_text(told["column"]), InSet(values), _group(told)), _flag(told["exclude"]))
        case "range":
            told = _fields(value, {"kind", "column", "from", "to", "exclude"}, {"group"})
            low, high = _rising(told["from"], told["to"])
            return Filter(OfColumn(_text(told["column"]), InRange(low, high), _group(told)), _flag(told["exclude"]))
        case "number":
            told = _fields(value, {"kind", "column", "test", "value"})
            return Filter(OfColumn(_text(told["column"]), NumberIs(_one_of(NumberTest, told["test"]), _number(told["value"]))), False)
        case "text":
            told = _fields(value, {"kind", "column", "test", "value"})
            return Filter(OfColumn(_text(told["column"]), TextIs(_one_of(TextTest, told["test"]), _text(told["value"]))), False)
        case "blank":
            told = _fields(value, {"kind", "column", "exclude"})
            return Filter(OfColumn(_text(told["column"]), IsBlank()), _flag(told["exclude"]))
        case _:
            _refuse()


def _shape(value: Any) -> Shape:
    kind = value.get("kind") if isinstance(value, dict) else None
    match kind:
        case "box":
            box = _fields(value, {"kind", "x", "y"})
            # A person can draw the rectangle from any of its corners.
            (left, right), (low, high) = sorted(_edges(box["x"])), sorted(_edges(box["y"]))
            return Shape(((left, low), (right, high)), True)
        case "lasso":
            return Shape(_corners(_fields(value, {"kind", "corners"})["corners"]), False)
        case _:
            _refuse()


def _in_plane(value: Any) -> InPlane:
    kind = value.get("kind") if isinstance(value, dict) else None
    match kind:
        case "box":
            box = _fields(value, {"kind", "x", "y"})
            x, y = (_fields(box[side], {"column", "from", "to"}) for side in ("x", "y"))
            (left, right), (low, high) = (_rising(side["from"], side["to"]) for side in (x, y))
            return InPlane(Axis(_text(x["column"])), Axis(_text(y["column"])), Shape(((left, low), (right, high)), True))
        case "lasso":
            lasso = _fields(value, {"kind", "x", "y", "corners"})
            return InPlane(_axis(lasso["x"]), _axis(lasso["y"]), Shape(_corners(lasso["corners"]), False))
        case _:
            _refuse()


def _objects(value: Any) -> ObjectsOf:
    told = _fields(value, {"channel", "width", "dark"})
    width = _rising(*_list(told["width"], 2, 2))
    if width[0] <= 0 or width[1] > _LARGEST:
        _refuse()
    return ObjectsOf(_integer(told["channel"], 0, _LARGEST), width, _flag(told["dark"]))


def _lights(value: Any) -> tuple[Light, ...]:
    lights = []
    for one in _list(value, 0, LIGHTS):
        told = _fields(one, {"channel", "color", "range", "ground"})
        if not _COLOR.fullmatch(_text(told["color"])):
            _refuse()
        red, green, blue = bytes.fromhex(told["color"][1:])
        between = None if told["range"] is None else _wide(told["range"])
        lights.append(Light(_integer(told["channel"], 0, _LARGEST), (red, green, blue), between, _flag(told["ground"])))
    _different([light.channel for light in lights])
    return tuple(lights)


def _axis(value: Any) -> Axis:
    told = _fields(value, {"column", "log", "zero"})
    zero = None if told["zero"] is None else _number(told["zero"])
    if zero is not None and zero <= 0:
        _refuse()
    return Axis(_text(told["column"]), _flag(told["log"]), zero)


def _corners(value: Any) -> tuple[Corner, ...]:
    return tuple(_edges(corner) for corner in _list(value, 3, CORNERS))


def _group(told: dict[str, Any]) -> tuple[str, str | None] | None:
    if "group" not in told:
        return None
    group = _fields(told["group"], {"column", "value"})
    return _text(group["column"]), None if group["value"] is None else _text(group["value"])


def _one_of(words: Any, value: Any) -> Any:
    return value if value in get_args(words) else _refuse()


def _flag(value: Any) -> bool:
    return value if isinstance(value, bool) else _refuse()


def _number(value: Any) -> float:
    return _edges([value, value])[0]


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


def _rising(low: Any, high: Any) -> tuple[float, float]:
    edges = _edges([low, high])
    return edges if edges[0] <= edges[1] else _refuse()


def _wide(value: Any) -> tuple[float, float]:
    """Two edges with something between them."""
    low, high = _edges(value)
    return (low, high) if low < high and math.isfinite(high - low) else _refuse()


def _places(value: Any) -> tuple[Place, ...]:
    places = []
    for one in _list(value, 1, GENOME_PLACES):
        told = _fields(one, {"sequence", "from", "to"})
        first = _integer(told["from"], 1, 1 << 40)
        places.append(Place(_text(told["sequence"]), first, _integer(told["to"], first, 1 << 40)))
    return tuple(places)


def _point(value: Any) -> Point:
    x, y, z = (_number(one) for one in _list(value, 3, 3))
    return x, y, z


def _bins(value: Any) -> tuple[int, int]:
    first, end = (_integer(at, 0, _LARGEST) for at in _list(value, 2, 2))
    return (first, end) if first < end else _refuse()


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
