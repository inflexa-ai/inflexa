"""The levels that the reader makes, and the memory that they need."""

import io
import itertools
import threading
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from typing import Any

import numpy as np
import pytest
from PIL import Image as Picture

from tests.host import Host
from tests.image_file import GRAY, Array, File, picture
from tests.test_hostile_images import tiff


def mean_of(data: Array, scale: int) -> Array:
    """The mean of each square. The squares at the edge are filled with `NaN`, which the mean leaves out."""
    height, width = (-(-size // scale) for size in data.shape)
    means = np.empty((height, width))
    # The numbers of a whole plane need some GiB, thus this goes over one part of it at a time.
    step = max(1, 2048 // scale)
    for top, left in itertools.product(range(0, height, step), range(0, width, step)):
        part = data[top * scale : (top + step) * scale, left * scale : (left + step) * scale]
        rows, columns = (-(-size // scale) for size in part.shape)
        filled = np.full((rows * scale, columns * scale), np.nan)
        filled[: part.shape[0], : part.shape[1]] = part
        means[top : top + step, left : left + step] = np.nanmean(filled.reshape(rows, scale, columns, scale), axis=(1, 3))
    return means


@pytest.mark.parametrize("kind", ["u1", "u2", "i2", "f4"])
@pytest.mark.parametrize("settings", [{"rowsperstrip": 1}, {"rowsperstrip": 1100, "compression": "deflate"}, {"tile": (256, 256)}])
def test_a_flat_image_gets_small_levels(file: File, kind: str, settings: dict[str, Any]) -> None:
    data = picture(1100, 2051, kind) - (np.array(60, kind) if kind in ("i2", "f4") else np.array(0, kind))
    [image] = file.write(data, **settings, **GRAY).images
    assert [(level["width"], level["height"]) for level in image["levels"]] == [(2051, 1100), (1026, 550), (513, 275), (257, 138)]
    np.testing.assert_array_equal(file.level(0)[0], data)
    for level in (1, 2, 3):
        [values] = file.level(level)
        expected = mean_of(data, 1 << level)
        np.testing.assert_array_equal(values, np.rint(expected).astype(kind) if kind != "f4" else expected.astype("f4"))


@pytest.mark.parametrize(("height", "width"), [(9_000, 9_000), (1_024, 262_144)])
def test_a_plane_that_needs_more_than_one_band(file: File, height: int, width: int) -> None:
    """The wide plane needs bands in both directions: 512 of its rows have 128 MiB."""
    data = np.random.default_rng(6).integers(0, 256, (height, width), "u1")
    [image] = file.write(data, rowsperstrip=8, **GRAY).images
    last = len(image["levels"]) - 1
    np.testing.assert_array_equal(file.level(last)[0], np.rint(mean_of(data, 1 << last)).astype("u1"))


def test_a_read_of_few_tiles_that_are_far_apart_reads_little(file: File) -> None:
    """The two tiles cover 8 MiB of the plane, and the box around them covers all of it."""
    side = 22_434
    file.path.write_bytes(tiff(WIDTH=side, HEIGHT=side, ROWS=side, COUNTS=side**2))
    with file.path.open("r+b") as out:
        out.truncate(300 + side**2)
    before = file.reader.next_line()
    assert file.read([[0, 0], [10, 10]], level=2).status == 200
    assert file.reader.line(before)["storage_bytes"] < 150 << 20


def test_one_tile_that_is_asked_many_times(file: File) -> None:
    """The place that comes again adds nothing to what the tiles fill."""
    side = 22_434
    file.path.write_bytes(tiff(WIDTH=side, HEIGHT=side, ROWS=side, COUNTS=side**2))
    with file.path.open("r+b") as out:
        out.truncate(300 + side**2)
    before = file.reader.next_line()
    file.read([[0, 0]] * 14 + [[4, 4]], level=2)
    assert file.reader.line(before)["storage_bytes"] < 150 << 20


@pytest.mark.parametrize("width", [67_108_864, 67_108_865])
def test_the_widest_row(file: File, width: int) -> None:
    file.path.write_bytes(tiff(WIDTH=width, HEIGHT=2, ROWS=2, COUNTS=2 * width))
    with file.path.open("r+b") as out:
        out.truncate(300 + 2 * width)
    facts = file.facts()
    if width > 64 << 20:
        assert facts.refusal == (422, "too-large")
    else:
        assert file.read(level=len(facts.json["images"][0]["levels"]) - 1).status == 200


def test_the_widest_row_with_many_numbers_for_a_pixel(file: File) -> None:
    """One row has 64 MiB, which is the bound."""
    [image] = file.write(np.zeros((2, 1 << 20, 64), "u1"), planarconfig="contig", **GRAY).images
    assert file.read(channels=(63,), level=len(image["levels"]) - 1).status == 200


def test_a_plane_whose_numbers_need_more_than_a_read(file: File) -> None:
    """One channel has 2 MiB, and the file keeps it between 239 others."""
    file.write(np.zeros((1_500, 1_500, 240), "u1"), planarconfig="contig", compression="zstd", rowsperstrip=16, **GRAY)
    assert file.facts().refusal == (422, "too-large")


def test_a_pixel_with_very_many_numbers(file: File) -> None:
    """One tile of it has 75 MiB, also for one channel."""
    data = np.zeros((512, 512, 300), "u1")
    assert file.write(data, planarconfig="contig", **GRAY).facts().refusal == (422, "too-large")


@pytest.mark.parametrize(("side", "status"), [(22_434, 200), (22_435, 422)])
def test_a_small_level_that_needs_too_much(file: File, side: int, status: int) -> None:
    """The bound is 480 MiB. The file holds no pixels, thus an answer also shows that the facts read none."""
    file.path.write_bytes(tiff(WIDTH=side, HEIGHT=side, ROWS=side, COUNTS=side * side))
    answer = file.facts()
    assert (answer.status, answer.json.get("error")) == (status, "too-large" if status == 422 else None)


def test_the_largest_plane_with_no_compression(file: File) -> None:
    """The bytes of the whole plane and of the pages must fit into one read."""
    file.path.write_bytes(tiff(WIDTH=22_434, HEIGHT=22_434, ROWS=22_434, COUNTS=22_434**2))
    with file.path.open("r+b") as out:
        out.truncate(300 + 22_434**2)
    assert file.read(level=6).status == 200


@pytest.mark.parametrize(("kind", "shape"), [("u1", (13_000, 12_900, 3)), ("u2", (16_384, 15_360)), ("f8", (8_192, 7_680))])
def test_the_largest_plane_fits_the_memory(file: File, kind: str, shape: tuple[int, ...]) -> None:
    """The facts promise the last level, thus its tile must open for a plane at the bound of 480 MiB."""
    data = np.zeros(shape, kind)
    data[:, : shape[1] // 2] = 100
    colors = len(shape) == 3
    file.write(data, compression="zstd", rowsperstrip=16, photometric="rgb" if colors else "minisblack")
    [image] = file.images
    answer = file.read(channels=() if colors else (0,), level=len(image["levels"]) - 1)
    assert answer.status == 200, answer.json
    if not colors:
        size = answer.json["tiles"][0]
        values = answer.arrays["0/0"].reshape(size["height"], size["width"])
        assert (values[:, 0].min(), values[:, -1].max()) == (100, 0)


def test_the_largest_strip_fits_the_memory(file: File) -> None:
    """The strip has 64 MiB, and it packs to no less, because it is noise."""
    data = np.random.default_rng(4).integers(0, 1 << 16, (5_792, 5_792), "u2")
    file.write(data, compression="deflate", compressionargs={"level": 1}, rowsperstrip=5_792, **GRAY)
    [small] = file.read(level=4).arrays.values()
    np.testing.assert_array_equal(small[:4], np.rint([data[:16, at : at + 16].mean() for at in range(0, 64, 16)]))
    view = file.read([[column, row] for row in range(3) for column in range(3)])
    np.testing.assert_array_equal(view.arrays["8/0"].reshape(512, 512), data[1024:1536, 1024:1536])


def test_the_tiles_of_a_view_share_a_strip(file: File) -> None:
    """The image is one strip of 63 MiB. Without the share, 100 tiles need far more than the time of a read."""
    # Noise takes about half a second to unpack, and zeros take none.
    data = np.random.default_rng(2).integers(0, 16, (4_700, 4_700, 3), "u1")
    file.write(data, photometric="rgb", compression="deflate", compressionargs={"level": 1}, rowsperstrip=4_700)
    places = [[column, row] for row in range(10) for column in range(10)]
    answer = file.read(places, channels=())
    assert (answer.status, len(answer.json.get("tiles", []))) == (200, 100)


def test_a_large_view_of_a_level_that_the_reader_makes(file: File) -> None:
    data = np.zeros((8_192, 10_240, 3), "u1")
    data[4_096:] = 200
    file.write(data, photometric="rgb", compression="zstd", rowsperstrip=16)
    answer = file.read([[column, row] for row in range(8) for column in range(10)], channels=(), level=1)
    assert answer.status == 200, answer.json
    colors = [np.asarray(Picture.open(io.BytesIO(answer.arrays[f"{at}/0"].tobytes()))) for at in (39, 40)]
    assert [(int(color.min()), int(color.max())) for color in colors] == [(0, 0), (200, 200)]


def test_tiles_that_are_far_apart(file: File) -> None:
    data = picture(9_000, 9_000)
    answer = file.write(data, **GRAY).read([[0, 0], [17, 17]])
    assert answer.json["tiles"] == [{"width": 512, "height": 512}, {"width": 296, "height": 296}]
    np.testing.assert_array_equal(answer.arrays["0/0"].reshape(512, 512), data[:512, :512])
    np.testing.assert_array_equal(answer.arrays["1/0"].reshape(296, 296), data[8704:, 8704:])


@pytest.mark.parametrize("settings", [{"rowsperstrip": 12_000}, {"tile": (12_000, 6_000)}])
def test_a_compressed_strip_or_tile_that_is_too_large(file: File, settings: dict[str, Any]) -> None:
    file.write(np.zeros((12_000, 6_000), "u2"), compression="deflate", **settings, **GRAY)
    assert file.facts().refusal == (422, "too-large")


@contextmanager
def parallel_requests(host: Host, need: int) -> Iterator[Callable[[], int]]:
    """Observe the peak number of concurrent file requests on `host`, waiting briefly for `need` to overlap."""
    lock, ready, active, peak = threading.Lock(), threading.Event(), 0, 0

    def observe(_: object) -> bool:
        nonlocal active, peak
        with lock:
            active += 1
            peak = max(peak, active)
            if peak >= need:
                ready.set()
        ready.wait(0.5)
        with lock:
            active -= 1
        return False

    previous = host.fault
    host.fault = observe
    try:
        yield lambda: peak
    finally:
        host.fault = previous


def test_the_ranges_of_a_strip_band_come_at_the_same_time(file: File, host: Host) -> None:
    """A 48 MiB uncompressed strip TIFF splits into 6 ranges of 8 MiB that fetch in parallel."""
    data = np.zeros((4_096, 4_096, 3), "u1")
    data[:, :2_048] = 180
    file.write(data, photometric="rgb", rowsperstrip=1)
    assert file.facts().status == 200
    before = len(host.requests)
    with parallel_requests(host, need=4) as peak:
        answer = file.read([[0, 0]], channels=(), level=3)
    assert answer.status == 200
    assert len(host.requests) - before >= 6
    assert peak() >= 4
    drawn = np.asarray(Picture.open(io.BytesIO(answer.arrays["0/0"].tobytes())))
    assert drawn[:, :200].mean() > 170 and drawn[:, 300:].mean() < 10


def test_the_tiles_of_a_tiled_tiff_come_at_the_same_time(file: File, host: Host) -> None:
    """Scattered rows of TIFF tiles fetch in one parallel plan instead of one wait per row."""
    data = np.arange(2_048 * 4_096, dtype="u2").reshape(2_048, 4_096)
    file.write(data, tile=(256, 256), **GRAY)
    assert file.facts().status == 200
    before = len(host.requests)
    with parallel_requests(host, need=4) as peak:
        answer = file.read([[0, 0], [0, 1], [0, 2], [0, 3]])
    assert answer.status == 200
    assert len(host.requests) - before >= 8
    assert peak() >= 4
    np.testing.assert_array_equal(answer.arrays["3/0"].reshape(512, 512), data[1_536:2_048, :512])
