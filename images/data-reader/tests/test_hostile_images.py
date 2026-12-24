"""Broken and hostile image files. Each gives an answer of the contract, and no file stops the reads of another one."""

import struct
import zlib
from collections.abc import Iterator
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any

import numpy as np
import pytest
import tifffile

from tests.client import Reader
from tests.host import Host

WIDTH, HEIGHT, BITS, COMPRESSION, COLORS, PLACES, SAMPLES, ROWS, COUNTS = 256, 257, 258, 259, 262, 273, 277, 278, 279
TILE_WIDTH, TILE_HEIGHT = 322, 323
DEFLATE = 8
PIXELS = 200
ASKED: dict[str, Any] = {"image": "Image 1", "level": 0, "plane": 0, "time": 0, "channels": [0], "tiles": [[0, 0]]}
REFUSALS = {(422, "unsupported"), (422, "too-large")}


def page(next_page: int, **changes: int) -> bytes:
    """A page of 8 x 8 gray pixels at PIXELS, with changes."""
    tags = {"WIDTH": 8, "HEIGHT": 8, "BITS": 8, "COMPRESSION": 1, "COLORS": 1, "PLACES": PIXELS, "SAMPLES": 1, "ROWS": 8, "COUNTS": 64}
    tags.update(changes)
    entries = b"".join(struct.pack("<HHII", globals()[name], 4, 1, value) for name, value in tags.items())
    return struct.pack("<H", len(tags)) + entries + struct.pack("<I", next_page)


def tiff(**changes: int) -> bytes:
    return (b"II*\0" + struct.pack("<I", 8) + page(0, **changes)).ljust(PIXELS, b"\0") + bytes(range(64))


@pytest.fixture
def path(files: Path) -> Iterator[Path]:
    made = files / "hostile.tif"
    yield made
    made.unlink(missing_ok=True)


def read(reader: Reader, host: Host, path: Path, kind: str = "tiles") -> tuple[int, object]:
    return reader.read(host.grant(path.name), kind, limit=1, **(ASKED if kind == "tiles" else {})).refusal


def test_the_file_with_no_change_opens(reader: Reader, host: Host, path: Path) -> None:
    path.write_bytes(tiff())
    answer = reader.read(host.grant(path.name), "tiles", limit=1, **ASKED)
    assert answer.arrays["0/0"].tobytes() == bytes(range(64))


@pytest.mark.parametrize("size", range(4, PIXELS + 64, 13))
def test_a_file_that_is_cut(reader: Reader, host: Host, path: Path, size: int) -> None:
    path.write_bytes(tiff()[:size])
    assert read(reader, host, path) in REFUSALS


def test_a_file_that_is_cut_in_its_pixels(reader: Reader, host: Host, path: Path) -> None:
    """The first tile is there, and the last one is not."""
    data = np.random.default_rng(1).integers(0, 255, (1024, 1024), "u1")
    tifffile.imwrite(path, data, metadata=None, rowsperstrip=16, photometric="minisblack")
    path.write_bytes(path.read_bytes()[:800_000])
    grant = host.grant(path.name)
    answers = [reader.read(grant, "tiles", limit=1, **{**ASKED, "tiles": [place]}) for place in ([0, 0], [0, 1])]
    assert [answer.status for answer in answers] == [200, 422]
    np.testing.assert_array_equal(answers[0].arrays["0/0"].reshape(512, 512), data[:512, :512])


@pytest.mark.parametrize(
    "changes",
    [
        {"WIDTH": 1 << 31, "HEIGHT": 1 << 31},
        {"WIDTH": 0},
        {"HEIGHT": 0},
        {"PLACES": 1 << 31},
        {"COUNTS": 3},
        {"SAMPLES": 60_000},
        {"BITS": 7_000},
        {"COMPRESSION": 65_000},
        {"COLORS": 9},
    ],
)
def test_a_number_that_is_wrong(reader: Reader, host: Host, path: Path, changes: dict[str, int]) -> None:
    path.write_bytes(tiff(**changes))
    assert read(reader, host, path) in REFUSALS


@pytest.mark.parametrize("changes", [{"COUNTS": 1 << 31}, {"ROWS": 0}, {"ROWS": 1 << 31}])
def test_a_number_that_does_not_matter(reader: Reader, host: Host, path: Path, changes: dict[str, int]) -> None:
    """The size of the picture still says which pixels it has. Many files have a wrong count of rows."""
    path.write_bytes(tiff(**changes))
    answer = reader.read(host.grant(path.name), "tiles", limit=1, **ASKED)
    assert answer.status in (200, 422)
    assert answer.status == 422 or answer.arrays["0/0"].tobytes() == bytes(range(64))


def test_no_samples(reader: Reader, host: Host, path: Path) -> None:
    """The strip has 77 MiB. With 0 samples for each pixel it would count as nothing."""
    path.write_bytes(tiff(COMPRESSION=DEFLATE, WIDTH=9_000, HEIGHT=9_000, ROWS=9_000, SAMPLES=0))
    assert read(reader, host, path, "facts") == (422, "unsupported")


@pytest.mark.parametrize("side", [1, 512])
def test_strips_that_say_that_they_are_tiles(reader: Reader, host: Host, path: Path, side: int) -> None:
    packed = zlib.compress(bytes(9_000 * 9_000), 1)
    tags = {"COMPRESSION": DEFLATE, "WIDTH": 9_000, "HEIGHT": 9_000, "ROWS": 9_000, "COUNTS": len(packed)}
    path.write_bytes(tiff(**tags, TILE_WIDTH=side, TILE_HEIGHT=side)[:PIXELS] + packed)
    assert read(reader, host, path) == (422, "unsupported")


def test_pages_that_lie_over_each_other(reader: Reader, host: Host, path: Path) -> None:
    """10,000 pages with 4,096 tags each, in a file of 280 kB."""
    pages, tags = 10_000, 4_096
    data = bytearray(b"II+\0" + struct.pack("<HHQ", 8, 0, 16) + pages * struct.pack("<Q", tags) + bytes(200_000))
    for at in range(pages - 1):
        struct.pack_into("<Q", data, 16 + 8 * at + 8 + 20 * tags, 16 + 8 * (at + 1))
    path.write_bytes(data)
    before = reader.next_line()
    assert read(reader, host, path, "facts") in REFUSALS
    assert reader.line(before)["memory_bytes"] < 200 << 20


def test_millions_of_pages_with_one_tag(reader: Reader, host: Host, path: Path) -> None:
    pages, size, start = 2_700_000, 18, 8
    data = np.zeros((pages, size), "u1")
    data[:, :14] = np.frombuffer(struct.pack("<HHHII", 1, WIDTH, 4, 1, 8), "u1")
    data[:, 14:] = (start + size * (np.arange(pages) + 1)).astype("<u4").view("u1").reshape(-1, 4)
    path.write_bytes(b"II*\0" + struct.pack("<I", start) + data.tobytes())
    assert read(reader, host, path, "facts") == (422, "too-large")


@pytest.mark.parametrize("big", [False, True])
@pytest.mark.parametrize("tags", [0, 1])
def test_very_many_pages_in_each_form_of_a_file(reader: Reader, host: Host, path: Path, tags: int, big: bool) -> None:
    pages, start = 300_000, 16 if big else 8
    count, place, entry = ("Q", "Q", struct.pack("<HHQQ", WIDTH, 4, 1, 8)) if big else ("H", "I", struct.pack("<HHII", WIDTH, 4, 1, 8))
    head = struct.pack("<" + count, tags) + tags * entry
    size = len(head) + struct.calcsize(place)
    data = np.zeros((pages, size), "u1")
    data[:, : len(head)] = np.frombuffer(head, "u1")
    data[:, len(head) :] = (start + size * (np.arange(pages) + 1)).astype("<u8" if big else "<u4").view("u1").reshape(pages, -1)
    data[-1, len(head) :] = 0
    first = b"II+\0" + struct.pack("<HHQ", 8, 0, start) if big else b"II*\0" + struct.pack("<I", start)
    path.write_bytes(first + data.tobytes())
    before = reader.next_line()
    refusal = read(reader, host, path, "facts")
    line = reader.line(before)
    assert line["memory_bytes"] < 300 << 20
    if tags == 0:
        # The library takes a page with no tags for a broken file.
        assert refusal == (422, "unsupported")
        return
    # The refusal comes at the first page above the bound for the tags.
    assert (refusal, line["reason"]) == ((422, "too-large"), "address_space")
    assert (32 << 20) < line["needed_bytes"] <= (32 << 20) + 300


def test_a_page_that_comes_after_itself(reader: Reader, host: Host, path: Path) -> None:
    """The chain ends at the first page that comes again."""
    path.write_bytes((b"II*\0" + struct.pack("<I", 8) + page(8)).ljust(PIXELS, b"\0") + bytes(range(64)))
    [image] = reader.read(host.grant(path.name), "facts", limit=1).json["images"]
    assert (image["planes"], image["times"]) == (1, 1)
    assert reader.read(host.grant(path.name), "tiles", limit=1, **ASKED).arrays["0/0"].tobytes() == bytes(range(64))


def test_a_large_compressed_strip_with_a_wrong_count_of_rows(reader: Reader, host: Host, path: Path) -> None:
    path.write_bytes(tiff(COMPRESSION=DEFLATE, WIDTH=9_000, HEIGHT=9_000, ROWS=0))
    assert read(reader, host, path, "facts") == (422, "too-large")


def with_tag(tag: int, form: int, length: int, value: int) -> bytes:
    """The good file with one more entry for a tag."""
    head, one = tiff()[:8], struct.pack("<HHII", tag, form, length, value)
    count = struct.unpack_from("<H", tiff(), 8)[0]
    return (head + struct.pack("<H", count + 1) + one + tiff()[10 : 10 + 12 * count] + bytes(4)).ljust(PIXELS, b"\0") + bytes(range(64))


@pytest.mark.parametrize("entry", [(COLORS, 4, 1, 0), (COMPRESSION, 4, 1, DEFLATE), (ROWS, 4, 1, 4), (WIDTH, 4, 1, 4)])
def test_a_tag_that_is_there_two_times(reader: Reader, host: Host, path: Path, entry: tuple[int, int, int, int]) -> None:
    """The library and the reader could each take another one."""
    path.write_bytes(with_tag(*entry))
    assert read(reader, host, path, "facts") == (422, "unsupported")


def test_a_tag_in_a_form_that_the_reader_does_not_know(reader: Reader, host: Host, path: Path) -> None:
    changed = tiff().replace(struct.pack("<HHI", COMPRESSION, 4, 1), struct.pack("<HHI", COMPRESSION, 2, 1))
    path.write_bytes(changed)
    assert read(reader, host, path, "facts") == (422, "unsupported")


def test_a_strip_that_unpacks_without_end(reader: Reader, host: Host, path: Path) -> None:
    """The strip says that it has 64 pixels, and it unpacks to 2 GiB."""
    packer, packed = zlib.compressobj(9), b""
    for _ in range(128):
        packed += packer.compress(bytes(1 << 24))
    packed += packer.flush()
    path.write_bytes(tiff(COMPRESSION=DEFLATE, COUNTS=len(packed))[:PIXELS] + packed)
    before = reader.next_line()
    assert read(reader, host, path)[0] in (200, 422)
    line = reader.line(before)
    assert line["reason"] in (None, "decode")
    assert line["memory_bytes"] < 500 << 20


def chain(path: Path, pages: int, apart: int) -> None:
    """Pages of zeros, each at the same distance from the one before. The last one has the pixels 0 to 63."""
    with path.open("wb") as out:
        out.write(b"II*\0" + struct.pack("<I", 8))
        for at in range(pages):
            out.seek(8 + at * apart)
            out.write(page(8 + (at + 1) * apart if at + 1 < pages else 0, PLACES=8 + at * apart + PIXELS))
        out.seek(8 + (pages - 1) * apart + PIXELS)
        out.write(bytes(range(64)))
        out.truncate(8 + pages * apart)


def test_thousands_of_small_pages(reader: Reader, host: Host, path: Path) -> None:
    # The pages are 257 MiB apart in all, which is more than the blocks that the decoder keeps.
    chain(path, 3000, 90_000)
    [image] = reader.read(host.grant(path.name), "facts", limit=1).json["images"]
    assert (image["planes"], image["times"]) == (3000, 1)
    last = reader.read(host.grant(path.name), "tiles", limit=1, **{**ASKED, "plane": 2999})
    assert last.arrays["0/0"].tobytes() == bytes(range(64))


def test_too_many_large_pages(reader: Reader, host: Host, path: Path) -> None:
    """The library takes the refused read for the end of the file. The answer must not give the pages before it."""
    chain(path, 700, 700_000)
    assert read(reader, host, path, "facts") == (422, "too-large")


def test_a_good_file_beside_the_hostile_ones(reader: Reader, host: Host, files: Path, path: Path) -> None:
    path.write_bytes(tiff(WIDTH=1 << 31, HEIGHT=1 << 31))
    good = files / "good.tif"
    good.write_bytes(tiff())
    with ThreadPoolExecutor(4) as pool:
        broken = [pool.submit(read, reader, host, path) for _ in range(3)]
        assert read(reader, host, good)[0] == 200
        assert all(one.result() in REFUSALS for one in broken)
    good.unlink()
