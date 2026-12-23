"""The stream of R, against a second library (`rdata`) and against broken streams."""

import bz2
import gzip
import lzma
import struct
import tracemalloc
import warnings
from collections.abc import Callable
from pathlib import Path
from typing import Any

import numpy as np
import pytest
import rdata

from data_reader import r
from data_reader.errors import ReadError
from data_reader.r import Part, RFile
from data_reader.warm import Held

FOLDER = Path(__file__).parent / "r"
FILES = sorted(
    path.name for path in FOLDER.iterdir() if path.suffix in (".rds", ".RData") and path.name not in ("types_ascii.rds", "raw.rds")
)


def opened(name: str) -> RFile:
    return RFile(Held((FOLDER / name).read_bytes()))


def pairs(value: Any) -> tuple[list[tuple[str, Any]], Any]:
    """The linked pairs of `rdata`, with their names."""
    found, attributes = [], None
    while value.info.type.name in ("LIST", "LANG", "CLO", "PROM", "DOT", "ATTRLANG"):
        tag = value.tag
        while tag is not None and tag.info.type.name == "REF":
            tag = tag.referenced_object
        attributes = attributes or value.attributes
        found.append((tag.value.value.decode() if tag and tag.info.type.name == "SYM" else "", value.value[0]))
        value = value.value[1]
    return ([*found, ("", value)] if value.info.type.name != "NILVALUE" else found), attributes


def compared(file: RFile, mine: Part, theirs: Any, seen: set[int]) -> int:
    """Compare two trees, and give the count of the parts."""
    if theirs.info.type.name == "REF":
        theirs = theirs.referenced_object
    kind = theirs.info.type.name
    if id(theirs) in seen:
        return 1
    seen.add(id(theirs))
    count, attributes = 1, theirs.attributes
    if kind in ("LIST", "LANG", "CLO", "PROM", "DOT", "ATTRLANG"):
        found, attributes = pairs(theirs)
        assert mine.items is not None
        assert mine.names == [name for name, _ in found]
        count += sum(compared(file, part, value, seen) for part, (_, value) in zip(mine.items, found, strict=True))
    elif kind in ("VEC", "EXPR"):
        assert mine.items is not None
        count += sum(compared(file, part, value, seen) for part, value in zip(mine.items, theirs.value, strict=True))
    elif kind in ("INT", "LGL", "REAL"):
        numbers, values = file.numbers(mine), theirs.value
        absent = np.ma.getmaskarray(values) if np.ma.isMaskedArray(values) else np.zeros(len(values), dtype=bool)
        assert mine.kind == {"INT": r.INTEGER, "LGL": r.LOGICAL, "REAL": r.REAL}[kind]
        np.testing.assert_array_equal(numbers == -(1 << 31) if kind != "REAL" else absent, absent)
        np.testing.assert_array_equal(numbers[~absent].astype("f8"), np.asarray(values)[~absent].astype("f8"))
    elif kind == "STR":
        assert file.texts(mine) == [None if text.value is None else text.value.decode() for text in theirs.value]
    elif kind == "SYM":
        assert mine.kind == r.SYMBOL
        assert file.name(mine) == theirs.value.value.decode()
    elif kind == "S4":
        assert mine.kind == r.OBJECT
    if attributes is not None and kind not in ("ENV", "BCODE", "EXTPTR"):
        found, _ = pairs(attributes)
        assert mine.attributes is not None
        assert list(mine.attributes) == [name for name, _ in found]
        count += sum(compared(file, mine.attributes[name], value, seen) for name, value in found)
    return count


@pytest.mark.parametrize("name", FILES)
def test_each_part_is_the_one_of_a_second_library(name: str) -> None:
    file = opened(name)
    with warnings.catch_warnings():
        warnings.simplefilter("ignore")
        theirs = rdata.parser.parse_file(FOLDER / name).object
    assert compared(file, file.top, theirs, set()) >= 1


def test_the_text_form_is_refused() -> None:
    with pytest.raises(ReadError) as error:
        opened("types_ascii.rds")
    assert error.value.code == "unsupported"


def test_raw_bytes_are_gone_over() -> None:
    file = opened("raw.rds")
    assert file.top.items
    assert file.texts(file.top.items[1]) == ["after"]


HEAD = b"X\n" + struct.pack(">iii", 2, 0, 0)
NOTHING = struct.pack(">i", r.NOTHING)


def integers(*values: int) -> bytes:
    return struct.pack(f">{len(values)}i", *values)


def refusal(data: bytes) -> str:
    """The code of the refusal, or "read". Each other error, for example one of Python, ends the test."""
    try:
        RFile(Held(data))
    except ReadError as error:
        return error.code
    return "read"


def plain(name: str) -> bytes:
    data = (FOLDER / name).read_bytes()
    return lzma.decompress(data) if data.startswith(b"\xfd7zXZ") else gzip.decompress(data) if data.startswith(b"\x1f") else data


@pytest.mark.parametrize("name", ["types_plain.rds", "language.rds", "seurat_v5.rds", "tables.RData"])
def test_no_integer_of_a_stream_is_trusted(monkeypatch: pytest.MonkeyPatch, name: str) -> None:
    """Each integer that the reader takes from a stream is a kind, a length, a count, or a reference. The test changes each one."""
    data = plain(name)
    places: set[int] = set()
    skip = r.Stream.skip

    def seen(self: r.Stream, count: int) -> int:
        places.add(at := skip(self, count))
        return at

    with monkeypatch.context() as patch:
        patch.setattr(r.Stream, "skip", seen)
        assert refusal(data) == "read"
    ordered = sorted(place for place in places if place + 4 <= len(data))
    step = max(1, len(ordered) // 120)
    results: dict[str, int] = {}
    tracemalloc.start()
    for place in ordered[::step]:
        [good] = struct.unpack_from(">i", data, place)
        for value in {good + 1, good - 1, 0, -1, -2, 255, 1 << 20, (1 << 31) - 1, -(1 << 31), good ^ 512, good ^ 1024} - {good}:
            if -(1 << 31) <= value < 1 << 31:
                code = refusal(data[:place] + integers(value) + data[place + 4 :])
                results[code] = results.get(code, 0) + 1
    peak = tracemalloc.get_traced_memory()[1]
    tracemalloc.stop()
    assert results.keys() <= {"unsupported", "too-large", "read"}
    assert results["unsupported"] > results.get("read", 0)
    assert peak < 20 * len(data) + (64 << 20)


@pytest.mark.parametrize("name", ["types_plain.rds", "language.rds", "tables.RData"])
def test_a_stream_that_is_cut_or_longer(name: str) -> None:
    data = plain(name)
    assert {refusal(data[:end]) for end in range(len(data))} == {"unsupported"}
    assert refusal(data + b"\0") == "unsupported"


@pytest.mark.parametrize("name", ["types.rds", "types_bzip2.rds", "types_xz.rds"])
def test_a_compressed_file_that_is_cut_or_changed(name: str) -> None:
    data = (FOLDER / name).read_bytes()
    whole = b"".join(r._pieces(Held(data)))
    for at in range(len(data)):
        assert refusal(data[:at]) == "unsupported"
        changed = data[:at] + bytes([data[at] ^ 16]) + data[at + 1 :]
        # Some places hold only the name of the computer or the time.
        assert refusal(changed) == "unsupported" or b"".join(r._pieces(Held(changed))) == whole


LENGTHS = {
    "a list": integers(r.LIST),
    "texts": integers(r.TEXT),
    "integers": integers(r.INTEGER),
    "numbers": integers(r.REAL),
    "raw bytes": integers(r.RAW),
}


@pytest.mark.parametrize("kind", LENGTHS)
@pytest.mark.parametrize(
    "length", [integers((1 << 31) - 1), integers(-1, 1, 0), integers(-1, 1 << 30, 0), integers(-1, -1, -1), integers(-2)]
)
def test_a_length_that_the_file_does_not_have(kind: str, length: bytes) -> None:
    tracemalloc.start()
    code = refusal(HEAD + LENGTHS[kind] + length + bytes(1000))
    peak = tracemalloc.get_traced_memory()[1]
    tracemalloc.stop()
    assert code in ("unsupported", "too-large")
    assert peak < 1 << 20


DEEP: dict[str, Callable[[int], bytes]] = {
    "a list in a list": lambda n: integers(r.LIST, 1) * n + NOTHING,
    "attributes of attributes": lambda n: (integers(r.LIST | 512, 0, r.PAIRS | 1024, r.SYMBOL, r.CHAR, 1) + b"a") * n,
    "pairs in pairs": lambda n: integers(r.PAIRS) * n,
    "an environment in an environment": lambda n: integers(r.ENVIRONMENT, 0) * n,
    "a pointer in a pointer": lambda n: integers(r.POINTER) * n,
    "a compiled function in another": lambda n: integers(r.BYTECODE, 0) + (integers(r.INTEGER, 0, 1, r.BYTECODE)) * n,
    "a call in a call": lambda n: integers(r.BYTECODE, 0, r.INTEGER, 0, 1) + integers(r.CALL, r.NOTHING) * n,
    "a compact vector in another": lambda n: integers(238) * n,
}


@pytest.mark.parametrize("form", DEEP)
def test_a_very_deep_object(form: str) -> None:
    assert refusal(HEAD + DEEP[form](100_000)) == "too-large"


def test_pairs_have_no_depth() -> None:
    """A long chain of pairs is flat, as the frame of an environment is."""
    file = RFile(Held(HEAD + integers(r.PAIRS, r.NOTHING) * 50_000 + NOTHING))
    assert file.top.items is not None
    assert len(file.top.items) == 50_000


@pytest.mark.parametrize("pack", [gzip.compress, bz2.compress, lzma.compress, bytes])
def test_a_file_that_unpacks_without_end(monkeypatch: pytest.MonkeyPatch, pack: Callable[[bytes], bytes]) -> None:
    monkeypatch.setattr(r, "UNPACKED_BYTES", 32 << 20)
    data = pack(HEAD + integers(r.RAW, 100 << 20) + bytes(100 << 20))
    tracemalloc.start()
    file = Held(data)
    base = tracemalloc.get_traced_memory()[0]
    with pytest.raises(ReadError) as error:
        RFile(file)
    peak = tracemalloc.get_traced_memory()[1] - base
    tracemalloc.stop()
    assert error.value.code == "too-large"
    assert peak < 80 << 20


def test_too_many_parts(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(r, "R_PARTS", 1000)
    assert refusal(HEAD + integers(r.LIST, 999) + NOTHING * 999) == "read"
    assert refusal(HEAD + integers(r.LIST, 1000) + NOTHING * 1000) == "too-large"


@pytest.mark.parametrize("name", ["seurat_v5.rds", "seurat_v3.rds", "sce.rds"])
def test_a_read_goes_without_the_numbers_that_it_does_not_need(monkeypatch: pytest.MonkeyPatch, name: str) -> None:
    monkeypatch.setattr(r, "_LARGE", 1)
    data = Held((FOLDER / name).read_bytes())
    whole, less = RFile(data), RFile(data, {"assays"})
    assert len(less._stream.data) < 0.6 * len(whole._stream.data)

    def same(one: Part, two: Part, below: bool) -> None:
        assert (one.kind, one.count) == (two.kind, two.count)
        if one.kind == r.TEXT:
            assert whole.texts(one) == less.texts(two)
        elif one.kind in (r.INTEGER, r.LOGICAL, r.REAL) and one.count:
            assert bool(two.dropped) == (below and one.kind != r.LOGICAL)
            if not two.dropped:
                np.testing.assert_array_equal(whole.numbers(one), less.numbers(two))
        for key, part in (one.attributes or {}).items():
            same(part, (two.attributes or {})[key], below or (one.kind == r.OBJECT and key == "assays"))
        if one.kind != r.ENVIRONMENT:
            for part, other in zip(one.items or [], two.items or [], strict=True):
                same(part, other, below)

    same(whole.top, less.top, False)


def test_a_dropped_array_gives_no_number(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(r, "_LARGE", 1)
    file = RFile(Held((FOLDER / "seurat_v3.rds").read_bytes()), {"meta.data"})
    assert file.top.attributes
    [column] = [part for part in file.top.attributes["meta.data"].items or [] if part.kind == r.REAL and part.dropped][:1]
    with pytest.raises(ReadError):
        file.numbers(column)
