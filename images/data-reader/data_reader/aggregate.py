"""An answer over groups of rows: how many rows pass some filters, and what some columns and features are in them. A row is a cell of a
study, or a row of a table that is in memory. `scan` answers the same question for a table that is not.

It goes over each cell of the file and never over a sample. A large feature needs more reads than one, thus each read answers for its own
part of the cells, and a client adds the counts and the sums of all parts. The filters are the ones of a view of cells, and they must keep
the same cells as the page does.
"""

import math
from collections.abc import Callable, Sequence
from typing import Any, NoReturn, Protocol

import numpy as np

from data_reader.errors import ReadError
from data_reader.hdf5 import Array
from data_reader.limits import GROUPS, MEASURED_NUMBERS, PARTS
from data_reader.matrix import part_of
from data_reader.request import (
    Axis,
    Corner,
    Filter,
    InPlane,
    InRange,
    InRegion,
    InSet,
    IsBlank,
    NumberIs,
    NumberTest,
    OfColumn,
    Read,
    TextIs,
    TextTest,
)
from data_reader.table import Groups
from data_reader.table_cell import EXACT, number_of

_NUMBER_TESTS: dict[NumberTest, Callable[[Array, float], Array]] = {
    "equals": lambda values, value: values == value,
    "notEqual": lambda values, value: values != value,
    "lessThan": lambda values, value: values < value,
    "lessThanOrEqual": lambda values, value: values <= value,
    "greaterThan": lambda values, value: values > value,
    "greaterThanOrEqual": lambda values, value: values >= value,
    "absGreaterThan": lambda values, value: np.abs(values) > value,
    "absLessThan": lambda values, value: np.abs(values) < value,
}
_TEXT_TESTS: dict[TextTest, Callable[[str, str], bool]] = {
    "contains": lambda name, value: value in name,
    "notContains": lambda name, value: value not in name,
    "equals": lambda name, value: name == value,
    "notEqual": lambda name, value: name != value,
    "startsWith": lambda name, value: name.startswith(value),
    "endsWith": lambda name, value: name.endswith(value),
}


class Rows(Protocol):
    count: int

    def has_column(self, name: str) -> bool: ...
    def column(self, name: str, rows: Array) -> Groups | Array: ...
    def map(self, name: str) -> tuple[Array, Array]: ...
    def place(self, name: str) -> Any:
        """Where the feature is. A name that is not there gives `not_found`."""

    def parts(self, rows: Array, places: Sequence[Any]) -> int: ...
    def features(self, places: Sequence[Any], rows: Array) -> list[Array]: ...


def aggregate(cells: Rows, read: Read) -> dict[str, Any]:
    every = np.arange(cells.count)
    columns: dict[str, Groups | Array] = {}

    def column(name: str) -> Groups | Array:
        if name not in columns:
            columns[name] = cells.column(name, every)
        return columns[name]

    by = None if read.by is None else _groups(column(read.by))
    asked = [*read.measures, *(name for one in read.filters for name in named(one))]
    places = {name: cells.place(name) for name in dict.fromkeys(asked) if not cells.has_column(name)}
    of_features = [one for one in read.filters if any(name in places for name in named(one))]
    axes = [name for one in read.filters if isinstance(one.rule, InPlane) for name in named(one)]
    if any(isinstance(column(name), Groups) for name in [*read.measures, *axes] if name not in places):
        refuse()
    # A question whose other filters keep no cell reads no feature, thus its form must not wait for the numbers.
    for one in of_features:
        if isinstance(one.rule, OfColumn):
            if isinstance(one.rule.condition, TextIs):
                refuse()
            if one.rule.group:
                column(one.rule.group[0])

    kept = np.ones(cells.count, dtype=bool)
    for one in read.filters:
        if one not in of_features:
            kept &= _passing(cells, one, every, column, column)
    rows = np.flatnonzero(kept)
    # The filters of the columns cost little, thus only the cells that they keep need a read of a feature.
    parts = _parts(cells, [*places.values()], rows)
    if read.part >= parts:
        refuse()
    rows = part_of(rows, read.part, parts)
    numbers = dict(zip(places, cells.features([*places.values()], rows), strict=True)) if places and len(rows) else {}

    kept = np.ones(len(rows), dtype=bool)
    if len(rows):
        for one in of_features:
            kept &= _passing(cells, one, rows, lambda name: numbers[name] if name in numbers else _values(column(name))[rows], column)
    codes = np.zeros(cells.count, dtype="i1") if by is None else by.codes
    # A file can name many more groups than its cells have, thus only the groups with a cell get a place.
    present, mine = np.unique(codes[rows[kept]], return_inverse=True)
    if len(present) * max(1, len(read.measures)) > GROUPS:
        raise ReadError("too-large", "answer_size")
    counts = np.bincount(mine, minlength=len(present))
    measured = [
        _measured(numbers[name][kept] if name in numbers else _values(column(name))[rows[kept]], mine, len(counts), parts == 1)
        if len(rows)
        else []
        for name in read.measures
    ]
    return {
        "rows": cells.count,
        "matching": len(mine),
        "parts": parts,
        "groups": [
            {"name": by.names[code] if by and code >= 0 else None, "count": int(counts[at]), "measures": [one[at] for one in measured]}
            for at, code in enumerate(present.tolist())
        ],
    }


def _groups(column: Groups | Array) -> Groups:
    """The groups of a column. Whole numbers are the names of groups too, for example the numbers of clusters."""
    if isinstance(column, Groups):
        return column
    present = ~np.isnan(column)
    numbers, mine = np.unique(column[present], return_inverse=True)
    if not np.all((np.abs(numbers) <= EXACT) & (np.trunc(numbers) == numbers)):
        refuse()
    codes = np.full(len(column), -1)
    codes[present] = mine
    return Groups(codes, [str(int(number)) for number in numbers])


def _parts(cells: Rows, places: list[Any], rows: Array) -> int:
    if not places or not len(rows):
        return 1
    numbers = len(places) * len(rows)
    parts = max(cells.parts(rows, places), math.ceil(numbers / MEASURED_NUMBERS))
    if parts > PARTS:
        raise ReadError("too-large", "address_space", needed=numbers * 8)
    return parts


def _measured(values: Array, codes: Array, groups: int, is_all: bool) -> list[dict[str, Any]]:
    """For each group: the rows with a number, their sum, and how many are above 0. A number that is not finite is null. The medians of
    parts do not add up, thus only an answer with all rows has a spread."""
    present = ~np.isnan(values)
    values, codes = values[present], codes[present]
    counts = np.bincount(codes, minlength=groups).tolist()
    sums = np.bincount(codes, weights=values, minlength=groups).tolist()
    above = np.bincount(codes[values > 0], minlength=groups).tolist()
    spreads = _spreads(values, codes, counts) if is_all else [None] * groups
    return [
        {"count": count, "sum": finite(told), "above": over, "spread": spread}
        for count, told, over, spread in zip(counts, sums, above, spreads, strict=True)
    ]


def _spreads(values: Array, codes: Array, counts: list[int]) -> list[dict[str, float | None] | None]:
    ordered = values[np.lexsort((values, codes))].astype("f8")
    out: list[dict[str, float | None] | None] = []
    start = 0
    for count in counts:
        mine, start = ordered[start : start + count], start + count
        if not count:
            out.append(None)
            continue
        low, high = float(mine[(count - 1) // 2]), float(mine[count // 2])
        median = low if low == high else low + (high - low) / 2
        out.append({"min": finite(float(mine[0])), "median": finite(median), "max": finite(float(mine[-1]))})
    return out


def finite(value: float) -> float | None:
    """JSON has no other number."""
    return value if math.isfinite(value) else None


def named(one: Filter) -> list[str]:
    """The columns and the features whose numbers or texts the filter compares."""
    match one.rule:
        case InPlane(x, y):
            return [x.column, y.column]
        case OfColumn(name):
            return [name]
        case InRegion():
            return []


def _passing(
    cells: Rows, one: Filter, rows: Array, column: Callable[[str], Groups | Array], whole: Callable[[str], Groups | Array]
) -> Array:
    """Whether each of the rows passes the filter. `column` gives the values of the rows, and `whole` the ones of all cells."""
    rule = one.rule
    if isinstance(rule, InRegion):
        passes = _inside(rule.shape, rule.is_box, *(axis.astype("f8") for axis in cells.map(rule.map)))
    elif isinstance(rule, InPlane):
        shape = tuple((corner(rule.x, x), corner(rule.y, y)) for x, y in rule.shape)
        passes = _inside(shape, rule.is_box, *(_drawn(axis, _values(column(axis.column)).astype("f8")) for axis in (rule.x, rule.y)))
    else:
        passes = _holds(rule.condition, column(rule.column))
        if rule.group:
            name, value = rule.group
            passes = passes & _holds(IsBlank() if value is None else InSet((value,)), whole(name))[rows]
    return ~passes if one.exclude else passes


def _holds(condition: InSet | InRange | NumberIs | TextIs | IsBlank, column: Groups | Array) -> Array:
    """A cell with no value passes only the condition that asks for it."""
    if isinstance(column, Groups):
        match condition:
            case InSet(values):
                return _of_names(column, set(values).__contains__, False)
            case TextIs(test, value):
                return _of_names(column, lambda name: _TEXT_TESTS[test](name.lower(), value.lower()), False)
            case IsBlank():
                return _of_names(column, lambda _: False, True)
            case _:
                refuse()
    # The page has each number with 64 bits. With the 32 bits of the file, a stored 0.1 would be equal to 0.1 here and not there.
    column = column.astype("f8")
    match condition:
        case InSet(values):
            return np.isin(column, [number for value in values if (number := number_of(value)) is not None])
        case InRange(low, high):
            return (column >= low) & (column <= high)
        case NumberIs(number_test, number):
            return _NUMBER_TESTS[number_test](column, number) & ~np.isnan(column)
        case IsBlank():
            return np.isnan(column)
        case _:
            refuse()


def _of_names(column: Groups, passes: Callable[[str], bool], missing: bool) -> Array:
    """A file has few names and many cells, thus each name takes the test one time. The last place is for the code -1."""
    found: Array = np.array([*(passes(name) for name in column.names), missing], dtype=bool)[column.codes]
    return found


def _drawn(axis: Axis, values: Array) -> Array:
    """The place of each value on the axis. A value with no place is in no shape."""
    if not axis.log:
        return values
    if axis.zero is not None:
        values = np.where(values == 0, axis.zero, values)
    drawn: Array = np.log10(np.where(values > 0, values, np.nan))
    return drawn


def corner(axis: Axis, value: float) -> float:
    """An app computes a corner from its place on the screen, and a place past the smallest number gives a 0."""
    return math.log10(max(value, math.ulp(0))) if axis.log else value


def _inside(shape: tuple[Corner, ...], is_box: bool, x: Array, y: Array) -> Array:
    if is_box:
        (left, low), (right, high) = shape
        within: Array = (x >= left) & (x <= right) & (y >= low) & (y <= high)
        return within
    # A ray from the point crosses the line an odd number of times. The form is the one of `lassoTest` in the contracts of the harness.
    inside = np.zeros(len(x), dtype=bool)
    x1, y1 = shape[-1]
    for x2, y2 in shape:
        if y1 != y2:
            inside ^= ((y1 > y) != (y2 > y)) & (x < (x2 - x1) * ((y - y1) / (y2 - y1)) + x1)
        x1, y1 = x2, y2
    return inside


def _values(column: Groups | Array) -> Array:
    return refuse() if isinstance(column, Groups) else column


def refuse() -> NoReturn:
    """The question has a correct form, but it does not fit the kinds of the columns of this file."""
    raise ReadError("bad_request", "form")
