"""The slides of 3DHISTECH in the viewer of images. A slide is a file beside a folder, and the tests make both."""

import time
from collections.abc import Iterator
from dataclasses import replace
from pathlib import Path
from typing import Any

import numpy as np
import pytest

from tests.client import Reader
from tests.host import Host
from tests.image_file import assert_fields, fields
from tests.slide_file import PHOTO, SIDE, Item, Slide, SlideFile, photo, scanned

UNSUPPORTED = (422, "unsupported")
# The scanner stores blue as 0, thus these filters are the red, the green, and the blue of a stored picture.
FILTERS = (("DAPI", 2), ("FITC", 1), ("TRITC", 0))
DYES = Slide(scanned(), filters=FILTERS)
ALL = (0, 1, 2)


@pytest.fixture
def slide(reader: Reader, host: Host, files: Path) -> Iterator[SlideFile]:
    made = SlideFile(reader, host, files)
    yield made
    for name in [made.path.name, *getattr(made, "members", ())]:
        (files / name).unlink(missing_ok=True)


@pytest.mark.parametrize("form", ["JPEG", "PNG", "BMP"])
def test_a_slide_with_colors(slide: SlideFile, form: str) -> None:
    slide.put(Slide({(0, 0): (fields(*PHOTO[:2]), (0, 0))}, levels=2, form=form).files())
    [image] = slide.images
    assert (image["name"], image["kind"], image["pixels"]) == ("A slide", "image", {"kind": "color"})
    assert image["levels"] == [{"width": 256, "height": 192}, {"width": 128, "height": 96}]
    assert (image["micrometers"], image["planes"], image["times"]) == (0.25, 1, 1)
    for level in range(2):
        assert_fields(slide.level(level, channels=())[0])


@pytest.mark.parametrize("table", ["plain", "packed", "none"])
def test_the_photos_of_a_slide_with_three_filters(slide: SlideFile, table: str) -> None:
    made = replace(DYES, table=table)
    slide.put(made.files())
    [image] = slide.images
    assert image["pixels"] == {"kind": "channels", "type": "u1", "channels": [{"name": name, "range": None} for name, _ in FILTERS]}
    np.testing.assert_array_equal(np.dstack(slide.level(channels=ALL)), made.full)


def test_filters_in_another_order(slide: SlideFile) -> None:
    made = replace(DYES, filters=(("One", 0), ("Two", 2)))
    slide.put(made.files())
    two, one = slide.level(channels=(1, 0))
    np.testing.assert_array_equal(one, made.full[..., 2])
    np.testing.assert_array_equal(two, made.full[..., 0])


@pytest.mark.parametrize("table", ["plain", "none"])
def test_the_smaller_levels(slide: SlideFile, table: str) -> None:
    """Each photo has one value. In a level with many photos in one picture, each one is at its own place."""
    made = replace(DYES, photos=scanned(lambda at: np.full(PHOTO, 100 + 30 * at, "u1")), table=table, levels=6)
    slide.put(made.files())
    levels = slide.images[0]["levels"]
    assert len(levels) == 6
    for at in range(6):
        [found] = slide.level(at)
        # A pixel can be the one of the next photo at an edge, thus this looks at the full image around each pixel.
        full, step = made.full[..., 0], 1 << at
        reach = 2 * step
        around = np.pad(full, reach, mode="edge")
        for y, x in np.ndindex(found.shape):
            near = around[y * step : y * step + 2 * reach, x * step : x * step + 2 * reach]
            assert found[y, x] in near, (at, y, x)


@pytest.mark.parametrize("place", [(0, 0), (3, 1), (5, 6)])
def test_the_pixels_of_a_smaller_level(slide: SlideFile, place: tuple[int, int]) -> None:
    """Each pixel is the nearest stored one, also when the photo lies between two pixels of the level."""
    pixels = photo(0)
    slide.put(replace(DYES, photos={(0, 0): (pixels, place)}).files())
    for at in range(1, 5):
        step = 1 << at
        stored = pixels[::step, ::step, 0]
        [found] = slide.level(at)
        wanted = np.full(found.shape, DYES.background[0])
        for y, x in np.ndindex(found.shape):
            from_x, from_y = x - place[0] / step, y - place[1] / step
            if -1 < from_x < stored.shape[1] and -1 < from_y < stored.shape[0]:
                near_x, near_y = (
                    min(max(0, int(np.floor(one + 0.5))), size - 1) for one, size in ((from_x, stored.shape[1]), (from_y, stored.shape[0]))
                )
                wanted[y, x] = stored[near_y, near_x]
        np.testing.assert_array_equal(found, wanted)


def test_a_smaller_level_with_no_picture(slide: SlideFile) -> None:
    slide.put(replace(DYES, items=lambda level, items: [] if level == 3 else items).files())
    assert slide.read(image="A slide", level=0).status == 200
    assert slide.read(image="A slide", level=3).refusal == UNSUPPORTED


def test_one_lost_picture_of_a_photo(slide: SlideFile) -> None:
    """The photo has other pictures in this level."""
    slide.put(replace(DYES, items=lambda level, items: items[1:] if level == 1 else items).files())
    assert slide.read(image="A slide", level=0).status == 200
    assert slide.read(image="A slide", level=1).refusal == UNSUPPORTED


def test_a_file_between_two_others_that_no_tile_needs(slide: SlideFile, host: Host) -> None:
    """The pictures of a tile are in the files around it, and it is so small that one request could take all."""
    files = replace(DYES, takes_turns=True, levels=1).files()
    [settings, index, first, second] = files
    slide.put({settings: files[settings], index: files[index], second: files[second], "Unused.dat": b"x", first: files[first]})
    before = len(host.requests)
    assert slide.read(image="A slide").status == 200
    assert {"Data0000.dat", "Data0001.dat"} <= {path.rpartition("/")[2].partition("?")[0] for path, _ in host.requests[before:]}
    assert not any("Unused" in path for path, _ in host.requests[before:])


def test_no_line_between_the_photos_of_a_smaller_level(slide: SlideFile) -> None:
    whole = {(x, y): (np.full(PHOTO, 200, "u1"), (239 * x + y, 175 * y + 2 * x)) for x in range(4) for y in range(4)}
    slide.put(Slide(whole, levels=7, filters=FILTERS).files())
    for at in range(7):
        [found] = slide.level(at)
        edge = -(-8 >> at)
        assert (found[edge : -edge or None, edge : -edge or None] == 200).all(), at


@pytest.mark.parametrize("change", [str.lower, str.upper])
def test_names_in_other_letters(slide: SlideFile, change: Any) -> None:
    slide.put({change(name): data for name, data in DYES.files().items()})
    np.testing.assert_array_equal(slide.level()[0], DYES.full[..., 0])


def test_only_the_first_file(slide: SlideFile) -> None:
    slide.put(DYES.files())
    slide.members = []
    assert slide.facts().refusal == UNSUPPORTED


def test_a_data_file_that_is_missing(slide: SlideFile) -> None:
    slide.put(DYES.files())
    slide.members.remove("slide/Data0001.dat")
    assert slide.read(image="A slide", level=0).status == 200
    assert slide.read(image="A slide", level=1).refusal == UNSUPPORTED


def test_a_data_file_with_another_version(slide: SlideFile, host: Host) -> None:
    slide.put(DYES.files())
    files = [host.file(name) for name in (slide.path.name, *slide.members)]
    assert slide.reader.read(host.grant(files=files), "facts").status == 200
    files[2]["headers"] = {"If-Match": '"another"'}
    assert slide.reader.read(host.grant(files=files), "facts").refusal == (409, "file_changed")


def test_a_second_file_that_no_read_needs(reader: Reader, host: Host, files: Path) -> None:
    (files / "second.txt").write_bytes(b"x")
    before = len(host.requests)
    assert reader.read(host.grant("dense.h5ad", "second.txt"), "facts").status == 200
    assert len(host.requests) > before
    assert not any("second" in path for path, _ in host.requests[before:])


@pytest.mark.parametrize(
    "change",
    [
        {"filters": (("One", 0), ("Two", 0))},
        {"filters": (("One", 0), ("Two", 3))},
        {"settings": {"IMAGE_FORMAT": "JPEGXR"}},
        {"settings": {"SLIDE_ID": "F" * 32}},
        {"items": lambda _, items: []},
        {"items": lambda level, items: [(1, *item[1:]) if level == 1 else item for item in items]},
        {"items": lambda _, items: [(1 << 20, *item[1:]) for item in items]},
        {"filters": (), "settings": {"SLIDE_TYPE": "SLIDE_TYPE_FLUORESCENCE"}},
    ],
)
def test_a_slide_that_could_show_wrong(slide: SlideFile, change: dict[str, Any]) -> None:
    slide.put(replace(DYES, **change).files())
    assert slide.facts().refusal == UNSUPPORTED


@pytest.mark.parametrize("table", ["plain", "none"])
@pytest.mark.parametrize("level", [1, 2, 3])
def test_an_index_that_leaves_a_photo_out(slide: SlideFile, level: int, table: str) -> None:
    """The place of the photo must not look like empty glass."""

    def without(at: int, items: list[Item]) -> list[Item]:
        columns = SIDE * DYES.grid[0]
        return [item for item in items if at != level or item[0] % columns >= SIDE or item[0] // columns >= SIDE]

    slide.put(replace(DYES, items=without, table=table).files())
    assert slide.read(image="A slide", level=0).status == 200
    assert slide.read(image="A slide", level=level).refusal == UNSUPPORTED


def test_the_pictures_of_a_view_come_at_the_same_time(slide: SlideFile, host: Host) -> None:
    slide.put(replace(DYES, table="none", space=100_000).files())
    assert slide.read(image="A slide").status == 200
    before, host.delay = len(host.requests), 0.1
    try:
        started = time.monotonic()
        assert slide.read([[0, 0], [1, 0]], image="A slide").status == 200
        took = time.monotonic() - started
    finally:
        host.delay = 0
    asked = len(host.requests) - before
    assert asked >= 50
    assert took < asked * 0.1 / 3


def test_a_photo_that_was_not_taken(slide: SlideFile) -> None:
    slide.put(DYES.files())
    found = np.dstack(slide.level(channels=ALL))
    np.testing.assert_array_equal(found[250, 350], DYES.background)


def test_a_tile_of_empty_glass(slide: SlideFile) -> None:
    made = replace(DYES, photos={(0, 0): (photo(0), (0, 0)), (3, 3): (photo(1), (720, 528))})
    slide.put(made.files())
    answer = slide.read([[1, 0]], image="A slide")
    assert answer.status == 200
    assert set(answer.arrays["0/0"].tolist()) == {int(made.background[0])}
