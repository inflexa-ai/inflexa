"""Broken and hostile slides of 3DHISTECH. Each gives an answer of the contract, and no slide stops the reads of another file."""

import io
import struct
import zlib
from collections.abc import Iterator
from concurrent.futures import ThreadPoolExecutor
from dataclasses import replace
from pathlib import Path
from typing import Any

import numpy as np
import pytest
from PIL import Image as Picture

from tests.client import Reader
from tests.host import Host
from tests.slide_file import HEIGHT, NAME, WIDTH, Slide, SlideFile, photo

GOOD = Slide({(0, 0): (photo(0), (0, 0)), (1, 0): (photo(1), (240, 2))}, levels=4, filters=(("Red", 2),))
FILES = GOOD.files()
RED = GOOD.full[..., 0]
REFUSALS = {(422, "unsupported"), (422, "too-large")}


@pytest.fixture
def slide(reader: Reader, host: Host, files: Path) -> Iterator[SlideFile]:
    made = SlideFile(reader, host, files)
    yield made
    for name in [made.path.name, *getattr(made, "members", ())]:
        (files / name).unlink(missing_ok=True)


def levels_of(slide: SlideFile, files: dict[str, bytes]) -> list[tuple[int, Any]]:
    """The refusal of the facts, or the refusal or the pixels of the first tile of each level."""
    slide.put(files)
    facts = slide.facts()
    if facts.status != 200:
        return [facts.refusal]
    [image] = facts.json["images"]
    answers = [slide.read(image=image["name"], level=level) for level in range(len(image["levels"]))]
    return [(200, answer.arrays["0/0"].tobytes()) if answer.status == 200 else answer.refusal for answer in answers]


@pytest.fixture
def good(slide: SlideFile) -> list[tuple[int, Any]]:
    """What the slide with no change gives. Its full image has the known pixels."""
    found = levels_of(slide, FILES)
    assert len(found) == GOOD.levels
    assert found[0] == (200, RED[:512, :512].tobytes())
    assert {status for status, _ in found} == {200}
    return found


@pytest.mark.parametrize("part", range(1, 12))
@pytest.mark.parametrize("name", FILES)
def test_a_file_of_the_folder_that_is_cut(slide: SlideFile, good: list[tuple[int, Any]], name: str, part: int) -> None:
    """A level opens with the right pixels, or it does not open."""
    found = levels_of(slide, {**FILES, name: FILES[name][: len(FILES[name]) * part // 12]})
    assert set(found) & REFUSALS
    assert all(one in REFUSALS or one == good[level] for level, one in enumerate(found))


@pytest.mark.parametrize("name", ["Slidedat.ini", "Index.dat", "Data0000.dat"])
def test_bytes_that_are_wrong(slide: SlideFile, name: str) -> None:
    whole = np.frombuffer(FILES[name], "u1")
    for seed in range(40):
        random = np.random.default_rng(seed)
        changed = whole.copy()
        places = random.integers(0, len(whole), 12)
        changed[places] = random.choice([0, 1, 0x39, 0x7F, 0x80, 0xFF], 12)
        for status, answer in levels_of(slide, {**FILES, name: changed.tobytes()}):
            assert status == 200 or (status, answer) in REFUSALS, seed


HUGE = str(1 << 40)
SETTINGS = {
    "a grid that is too large": {"IMAGENUMBER_X": HUGE, "IMAGENUMBER_Y": HUGE},
    "a grid with no cell": {"IMAGENUMBER_X": "0"},
    "a grid below 0": {"IMAGENUMBER_X": "-8"},
    "a grid that is no number": {"IMAGENUMBER_X": "nan"},
    "half a photo": {"CameraImageDivisionsPerSide": "3"},
    "very many pictures in a photo": {"CameraImageDivisionsPerSide": HUGE},
    "very many levels": {"HIER_0_COUNT": HUGE},
    "very many layers": {"HIER_COUNT": HUGE, "HIER_0_NAME": "Another"},
    "very many filters": {"HIER_1_COUNT": HUGE},
    "a very large step": {"IMAGE_CONCAT_FACTOR": HUGE},
    "a step below 0": {"IMAGE_CONCAT_FACTOR": "-1"},
    "very large pictures": {"DIGITIZER_WIDTH": HUGE},
    "pictures with no pixel": {"DIGITIZER_WIDTH": "0"},
    "pictures of another size": {"DIGITIZER_WIDTH": str(WIDTH + 1)},
    "an overlap without end": {"OVERLAP_X": "inf"},
    "an overlap that is no number": {"OVERLAP_X": "nan"},
    "an overlap that is very large": {"OVERLAP_X": "-1e300"},
    "the index in another folder": {"INDEXFILE": "../slide/Index.dat"},
    "a data file in another folder": {"FILE_0": "../../secret"},
    "a very long number": {"IMAGENUMBER_X": "9" * 100_000},
}


@pytest.mark.parametrize("lie", SETTINGS)
def test_a_setting_that_is_wrong(slide: SlideFile, lie: str) -> None:
    assert levels_of(slide, {**FILES, "Slidedat.ini": replace(GOOD, settings=SETTINGS[lie]).files()["Slidedat.ini"]})[0] in REFUSALS


def with_items(change: Any) -> bytes:
    return replace(GOOD, items=lambda level, items: [change(*item) for item in items] if level == 0 else items).files()["Index.dat"]


INDEXES = {
    "a place outside of the file": with_items(lambda cell, start, size, file: (cell, 0xFFFFFFF0, size, file)),
    "a size outside of the file": with_items(lambda cell, start, size, file: (cell, start, 0xFFFFFFFF, file)),
    "a size of 0": with_items(lambda cell, start, size, file: (cell, start, 0, file)),
    "a file that is not there": with_items(lambda cell, start, size, file: (cell, start, size, 7)),
    "a cell outside of the grid": with_items(lambda cell, start, size, file: (0xFFFFFFFF, start, size, file)),
}


@pytest.mark.parametrize("lie", INDEXES)
def test_an_index_that_is_wrong(slide: SlideFile, lie: str) -> None:
    assert levels_of(slide, {**FILES, "Index.dat": INDEXES[lie]})[0] in REFUSALS


def test_a_chain_of_pages_with_no_end(slide: SlideFile) -> None:
    index = bytearray(FILES["Index.dat"])
    [table] = struct.unpack_from("<I", index, 5 + len(NAME))
    [first] = struct.unpack_from("<I", index, table)
    struct.pack_into("<I", index, first + 4, first)
    assert set(levels_of(slide, {**FILES, "Index.dat": bytes(index)})) <= REFUSALS


def test_a_table_of_places_that_unpacks_without_end(slide: SlideFile) -> None:
    """The table must have 18 bytes, and it unpacks to 1 GiB."""
    packed = replace(GOOD, table="packed").files()
    packer = zlib.compressobj(9)
    endless = b"".join(bytes(packer.compress(bytes(1 << 24))) for _ in range(64)) + packer.flush()
    index, data = bytearray(packed["Index.dat"]), packed["Data0000.dat"] + endless
    # The table is the last item of the index.
    struct.pack_into("<3I", index, len(index) - 12, len(packed["Data0000.dat"]), len(endless), 0)
    slide.put({**packed, "Index.dat": bytes(index), "Data0000.dat": data})
    before = slide.reader.next_line()
    assert slide.facts().refusal in REFUSALS
    assert slide.reader.line(before)["memory_bytes"] < 300 << 20


def test_a_table_of_places_that_is_cut(slide: SlideFile) -> None:
    """The first bytes of the packed table unpack to all places, and its check at the end is lost."""
    packed = replace(GOOD, table="packed").files()
    index = bytearray(packed["Index.dat"])
    [size] = struct.unpack_from("<I", index, len(index) - 8)
    struct.pack_into("<I", index, len(index) - 8, size - 2)
    slide.put({**packed, "Index.dat": bytes(index)})
    assert slide.facts().refusal == (422, "unsupported")


@pytest.mark.parametrize("table", ["plain", "packed"])
def test_a_table_of_places_with_no_item(slide: SlideFile, table: str) -> None:
    """The settings name the table, thus the pictures do not lie side by side."""
    files = replace(GOOD, table=table).files()
    index = bytearray(files["Index.dat"])
    [table_of_records] = struct.unpack_from("<I", index, 5 + len(NAME) + 4)
    struct.pack_into("<I", index, table_of_records + 4, 0)
    slide.put({**files, "Index.dat": bytes(index)})
    assert slide.facts().refusal == (422, "unsupported")


def test_bytes_after_a_packed_table_of_places(slide: SlideFile) -> None:
    packed = replace(GOOD, table="packed").files()
    index = bytearray(packed["Index.dat"])
    [size] = struct.unpack_from("<I", index, len(index) - 8)
    struct.pack_into("<I", index, len(index) - 8, size + 4)
    slide.put({**packed, "Index.dat": bytes(index), "Data0000.dat": packed["Data0000.dat"] + b"more"})
    assert slide.facts().refusal == (422, "unsupported")


def test_a_grid_with_too_many_photos_for_its_table(slide: SlideFile) -> None:
    """The settings tell the size of the table, thus the reader does not fetch it."""
    files = replace(GOOD, settings={"IMAGENUMBER_X": str(1 << 13), "IMAGENUMBER_Y": str(1 << 13)}).files()
    index = bytearray(files["Index.dat"])
    struct.pack_into("<2I", index, len(index) - 12, len(files["Data0000.dat"]), 5 << 20)
    slide.put({**files, "Index.dat": bytes(index), "Data0000.dat": files["Data0000.dat"] + bytes(5 << 20)})
    before = slide.reader.next_line()
    assert slide.facts().refusal == (422, "too-large")
    assert slide.reader.line(before)["storage_bytes"] < 2 << 20


@pytest.mark.parametrize("change", [{"NONHIER_1_COUNT": "0"}, {"NONHIER_1_VAL_0": "another"}])
@pytest.mark.parametrize("table", ["plain", "packed"])
def test_a_table_of_places_with_no_record(slide: SlideFile, table: str, change: dict[str, str]) -> None:
    slide.put(replace(GOOD, table=table, settings=change).files())
    assert slide.facts().refusal == (422, "unsupported")


def test_places_that_are_very_far_away(slide: SlideFile) -> None:
    far = Slide({(0, 0): (photo(0), (0, 0)), (1, 0): (photo(1), (0x7FFFFFFF, -0x80000000))}, filters=GOOD.filters)
    slide.put(far.files())
    [image] = slide.images
    for level in range(len(image["levels"])):
        assert slide.read(image=image["name"], level=level).status == 200


@pytest.mark.parametrize("size", [(WIDTH, HEIGHT + 1), (60_000, 60_000)])
def test_a_picture_with_another_size(slide: SlideFile, size: tuple[int, int]) -> None:
    """The size is in the head of the picture, and the reader looks at it before it takes the memory."""
    out = io.BytesIO()
    Picture.fromarray(np.zeros((HEIGHT, WIDTH, 3), "u1")).save(out, "PNG")
    head = bytearray(out.getvalue())
    struct.pack_into(">II", head, 16, *size)
    struct.pack_into(">I", head, 29, zlib.crc32(head[12:29]))
    data = bytearray(FILES["Data0000.dat"])
    start = data.index(b"\x89PNG")
    data[start : start + len(head)] = head
    before = slide.reader.next_line()
    slide.put({**FILES, "Data0000.dat": bytes(data)})
    assert slide.read(image="A slide").refusal == (422, "unsupported")
    assert slide.reader.line(before)["memory_bytes"] < 300 << 20


def test_two_files_with_one_name(slide: SlideFile) -> None:
    """Nothing tells which of the two is the right one."""
    slide.put(FILES)
    (slide.path.with_name("slide") / "INDEX.DAT").write_bytes(b"another")
    slide.members.append("slide/INDEX.DAT")
    assert slide.facts().refusal == (422, "unsupported")


def test_a_good_file_beside_hostile_slides(slide: SlideFile, host: Host, reader: Reader) -> None:
    slide.put({**FILES, "Slidedat.ini": replace(GOOD, settings={"IMAGENUMBER_X": HUGE}).files()["Slidedat.ini"]})
    with ThreadPoolExecutor(4) as pool:
        broken = [pool.submit(slide.facts) for _ in range(3)]
        assert reader.read(host.grant("dense.h5ad"), "facts").status == 200
        assert all(one.result().refusal in REFUSALS for one in broken)
