"""The numbers of an image. Each picture has round objects at known places, on a ground with noise."""

import json
from typing import Any

import numpy as np
import pytest
import tifffile

from data_reader.errors import ReadError
from data_reader.image_objects import objects
from data_reader.measure import measure
from data_reader.request import InImage, ObjectsOf, Read, Shape
from data_reader.shape import Box
from tests.image_file import GRAY, Array, File, fields

RADIUS = 10
LIGHT = 1_000


def picture(height: int, width: int, middles: list[tuple[int, int]], radius: int = RADIUS, light: int = LIGHT) -> Array:
    y, x = np.mgrid[-radius : radius + 1, -radius : radius + 1]
    disc = x**2 + y**2 <= radius**2
    out = np.random.default_rng(0).normal(200, 10, (height, width))
    for at_x, at_y in middles:
        out[at_y - radius : at_y + radius + 1, at_x - radius : at_x + radius + 1][disc] += light
    return out.astype("u2")


def box(x: tuple[float, float], y: tuple[float, float]) -> dict[str, Any]:
    return {"kind": "box", "x": x, "y": y}


ALL = box((0, 1e6), (0, 1e6))
OBJECTS = {"channel": 0, "width": [12, 32], "dark": False}


def form(**asked: Any) -> dict[str, Any]:
    question = {"image": "Image 1", "plane": 0, "time": 0, "channels": [0], "shape": ALL, "exclude": False, "objects": OBJECTS, "part": 0}
    return {**question, **asked}


def measured(file: File, **asked: Any) -> list[dict[str, Any]]:
    """The answer of each part."""
    parts: list[dict[str, Any]] = []
    while not parts or len(parts) < parts[0]["parts"]:
        answer = file.reader.read(file.grant, "measure", limit=1, **form(**asked, part=len(parts)))
        assert answer.status == 200, answer.json
        parts.append(answer.json)
    return parts


def found(parts: list[dict[str, Any]]) -> Array:
    return np.array([one for part in parts for one in part["objects"]["each"]], dtype="f8")


def refusal(file: File, **asked: Any) -> tuple[int, Any]:
    return file.reader.read(file.grant, "measure", limit=1, **form(**asked)).refusal


def assert_at(each: Array, middles: list[tuple[int, int]], within: float = 1.5) -> None:
    assert len(each) == len(middles)
    # A pixel has its middle at a half.
    away = np.linalg.norm(each[:, None, :2] - (np.array(middles) + 0.5)[None], axis=2)
    assert sorted(away.argmin(axis=1).tolist()) == list(range(len(middles)))
    assert away.min(axis=1).max() <= within


GRID = [(x, y) for x in range(40, 400, 50) for y in range(40, 300, 50)]


def test_each_object_with_its_middle_and_its_area(file: File) -> None:
    file.write(picture(320, 420, GRID), **GRAY)
    [part] = measured(file)
    assert_at(found([part]), GRID)
    np.testing.assert_allclose(found([part])[:, 2], np.pi * RADIUS**2, rtol=0.2)
    assert (part["objects"]["method"], part["objects"]["smaller"], part["objects"]["larger"]) == ("local-contrast-1", 0, 0)


def test_objects_that_touch(file: File) -> None:
    middles = GRID + [(x + 19, y) for x, y in GRID[::4]]
    file.write(picture(320, 440, middles), **GRAY)
    assert_at(found(measured(file)), middles, within=3)


def test_dark_objects(file: File) -> None:
    file.write(1_500 - picture(320, 420, GRID), **GRAY)
    assert_at(found(measured(file, objects={**OBJECTS, "dark": True})), GRID)
    assert not set(map(tuple, found(measured(file))[:, :2].round())) & {(x, y) for x, y in GRID}


def test_a_channel_in_the_object_and_around_it(file: File) -> None:
    """One stain fills the objects of the first half, and one is only on the skin of the others."""
    y, x = np.mgrid[:320, :420] + 0.5
    away = np.min([np.hypot(x - at_x - 0.5, y - at_y - 0.5) for at_x, at_y in GRID], axis=0)
    left = x < 215
    fills, skin = np.where(left & (away <= RADIUS), 900, 100), np.where(~left & (away > RADIUS + 1) & (away < RADIUS + 4), 900, 100)
    data = np.stack([picture(320, 420, GRID), fills, skin]).astype("u2")
    file.write(data, ome=True, metadata={"axes": "CYX"}, **GRAY)
    each = found(measured(file, image=file.images[0]["name"], channels=[1, 2]))
    is_left = each[:, 0] < 215
    fills_in, skin_in, fills_around, skin_around = each[:, 3:].T
    assert fills_in[is_left].min() > 750 > 200 > fills_in[~is_left].max()
    assert skin_around[~is_left].min() > 400 > 200 > skin_around[is_left].max()
    assert skin_in.max() < 200
    assert fills_around[~is_left].max() < 200


def test_the_pixels_of_a_shape_and_of_the_rest(file: File) -> None:
    data = np.random.default_rng(2).integers(0, 60_000, (2, 300, 400)).astype("u2")
    file.write(data, ome=True, metadata={"axes": "CYX"}, **GRAY)
    y, x = np.mgrid[:300, :400] + 0.5
    corners = [[10.3, 10.1], [350.2, 40.7], [60.9, 280.4]]
    edges = zip(corners, [*corners[1:], corners[0]], strict=True)
    inside = np.all([(x2 - x1) * (y - y1) > (y2 - y1) * (x - x1) for (x1, y1), (x2, y2) in edges], axis=0)
    for exclude in (False, True):
        shape = {"kind": "lasso", "corners": corners}
        [part] = measured(file, image=file.images[0]["name"], channels=[1, 0], shape=shape, exclude=exclude, objects=None)
        cut = data[:, inside ^ exclude]
        assert (part["pixels"], part["pixel"], part["objects"]) == (cut.shape[1], 1, None)
        expected = [{"count": len(one), "sum": int(one.sum()), "min": int(one.min()), "max": int(one.max())} for one in cut[::-1]]
        assert part["channels"] == expected


def test_a_square_at_the_edge_counts(file: File) -> None:
    """A square of pixels at the right or the bottom edge is smaller than the others, and its middle is still in the image."""
    file.write(np.full((201, 201), 7, "u1"), **GRAY)
    for shape in (ALL, box((0, 201), (0, 201))):
        [part] = measured(file, shape=shape, objects={**OBJECTS, "width": [90, 110]})
        assert (part["pixel"], part["pixels"], part["channels"][0]["count"]) == (4, 51 * 51, 51 * 51)


def test_a_pixel_that_is_no_number(file: File) -> None:
    data = np.array([[1.5, np.nan], [np.inf, 2]], "f4")
    file.write(data, **GRAY)
    [part] = measured(file, objects=None)
    assert part["channels"] == [{"count": 2, "sum": 3.5, "min": 1.5, "max": 2}]


def test_a_shape_takes_the_objects_with_their_middle_inside(file: File) -> None:
    file.write(picture(320, 420, GRID), **GRAY)
    # The edge at 141 goes through an object whose middle is at 140.5.
    left = [(x, y) for x, y in GRID if x < 141 and y < 120]
    assert_at(found(measured(file, shape=box((141, 0), (120, 0)))), left)
    assert_at(found(measured(file, shape=box((141, 0), (120, 0)), exclude=True)), [one for one in GRID if one not in left])
    corners = [[0, 0], [300, 0], [0, 300]]
    assert_at(found(measured(file, shape={"kind": "lasso", "corners": corners})), [(x, y) for x, y in GRID if x + y + 1 < 300])


def test_an_object_at_the_border_of_two_parts_is_in_one(file: File) -> None:
    middles = [(x, y) for x in range(24, 1500, 100) for y in range(24, 1300, 100)]
    assert (1024, 1024) in middles
    file.write(picture(1300, 1500, middles), tile=(256, 256), **GRAY)
    parts = measured(file)
    assert len(parts) == 4
    assert_at(found(parts), middles)
    assert sum(part["pixels"] for part in parts) == 1300 * 1500


def test_a_dim_place_beside_a_bright_one(file: File) -> None:
    """What is bright changes nothing at a distance of four times the largest width."""
    dim, bright = [one for one in GRID if one[0] < 200], [(x + 80, y) for x, y in GRID if x > 200]
    file.write(picture(320, 500, dim, light=150) + picture(320, 500, bright, light=30_000), **GRAY)
    assert_at(found(measured(file)), dim + bright)


def test_one_pixel_far_away_hides_nothing(file: File) -> None:
    data = picture(320, 1_000, GRID).astype("f4")
    data[160, 900] = 1e10
    file.write(data, **GRAY)
    each = found(measured(file))
    assert_at(each[each[:, 0] < 500], GRID)


def test_a_part_of_an_image_has_the_same_objects() -> None:
    rng = np.random.default_rng(2)
    crowd, (y, x) = rng.normal(100, 3, (400, 900)), np.mgrid[:400, :900]
    each = (rng.uniform(low, high, 3_000) for low, high in ((0, 900), (0, 400), (30, 400), (1.5, 4)))
    for at_x, at_y, light, width in zip(*each, strict=True):
        near = np.s_[max(0, int(at_y) - 14) : int(at_y) + 15, max(0, int(at_x) - 14) : int(at_x) + 15]
        crowd[near] += light * np.exp(-((x[near] - at_x) ** 2 + (y[near] - at_y) ** 2) / (2 * width**2))
    pixels = np.rint(crowd).astype("u2")
    whole = objects(pixels, 4, 13).inside > 0
    assert whole.sum() > 70_000
    for start in (97, 203, 301):
        part = objects(pixels[:, start:], 4, 13).inside > 0
        assert np.array_equal(whole[:, start + 150 :], part[:, 150:])


def test_a_crowd_with_no_gaps(file: File) -> None:
    middles = [(x + 11 * (row % 2), y) for row, y in enumerate(range(20, 500, 19)) for x in range(20, 480, 22)]
    y, x = np.mgrid[:520, :520] + 0.5
    away = np.min([np.hypot(x - at_x - 0.5, y - at_y - 0.5) for at_x, at_y in middles], axis=0)
    # Each object is brightest in its middle, and the light between two of them stays far above the ground.
    crowd = 800 + 700 * np.clip(1 - (away / 13) ** 2, 0, 1) + np.random.default_rng(5).normal(0, 10, away.shape)
    file.write(crowd.astype("u2"), **GRAY)
    each = found(measured(file, shape=box((40, 460), (40, 460))))
    assert len(each) == pytest.approx(sum(40 <= x + 0.5 <= 460 and 40 <= y + 0.5 <= 460 for x, y in middles), rel=0.05)


def test_objects_with_another_width_count_apart(file: File) -> None:
    file.write(picture(320, 420, GRID), **GRAY)
    [part] = measured(file, objects={**OBJECTS, "width": [25, 50]})
    assert (part["objects"]["each"], part["objects"]["smaller"]) == ([], len(GRID))
    [part] = measured(file, objects={**OBJECTS, "width": [12, 18]})
    assert part["objects"]["each"] == []


@pytest.mark.parametrize("width", [[4, 9], [12, 32], [30, 80]])
@pytest.mark.parametrize("noise", [0, 1, 30])
def test_a_ground_with_no_object(file: File, noise: int, width: list[int]) -> None:
    """The light is not even, as in a real microscope."""
    ground = np.random.default_rng(1).normal(200, noise, (700, 700)) + np.linspace(0, 20, 700)
    file.write(np.rint(ground).astype("u2"), **GRAY)
    assert measured(file, objects={**OBJECTS, "width": width})[0]["objects"]["each"] == []


def test_the_edge_of_a_bright_field_is_no_object(file: File) -> None:
    ground = np.random.default_rng(1).normal(200, 10, (700, 700)) + 800 * (np.arange(700) > 350)
    file.write(ground.astype("u2"), **GRAY)
    assert measured(file)[0]["objects"]["each"] == []


def test_a_fine_image_uses_coarser_pixels(file: File) -> None:
    middles = [(x, y) for x in range(100, 1500, 200) for y in range(100, 1500, 200)]
    file.write(picture(1600, 1600, middles, radius=40), tile=(256, 256), **GRAY)
    [part] = measured(file, objects={**OBJECTS, "width": [50, 110]})
    assert part["pixel"] == 2
    assert_at(found([part]), middles, within=3)
    np.testing.assert_allclose(found([part])[:, 2], np.pi * 40**2, rtol=0.2)


def test_a_file_whose_next_level_is_too_coarse(file: File) -> None:
    middles = [(x, y) for x in range(100, 1500, 200) for y in range(100, 1500, 200)]
    data = picture(1600, 1600, middles, radius=40)
    with tifffile.TiffWriter(file.path) as out:
        out.write(data, subifds=1, tile=(256, 256), metadata=None, **GRAY)
        out.write(data[4::8, 4::8], subfiletype=1, tile=(256, 256), metadata=None, **GRAY)
    assert [level["width"] for level in file.images[0]["levels"]] == [1600, 200]
    [part] = measured(file, objects={**OBJECTS, "width": [50, 110]})
    assert part["pixel"] == 2
    assert_at(found([part]), middles, within=3)


def test_the_pixels_of_a_large_image_come_from_a_coarser_level(file: File) -> None:
    # A level of 8,320 pixels has 81 parts, and its half has 25.
    file.write(np.full((8_320, 8_320), 7, "u1"), tile=(512, 512), compression="zlib", **GRAY)
    [answer] = [file.reader.read(file.grant, "measure", limit=1, **form(objects=None)).json]
    assert (answer["parts"], answer["pixel"]) == (25, 2)
    assert file.reader.read(file.grant, "measure", limit=1, **form(objects=None, shape=box((0, 900), (0, 900)))).json["pixel"] == 1


def test_the_asked_channel_and_plane(file: File) -> None:
    place = {(1, 0, 2): (50, 50), (0, 1, 2): (150, 150), (1, 1, 0): (50, 150)}
    every = [(time, plane, channel) for time in range(2) for plane in range(2) for channel in range(3)]
    data = np.stack([picture(200, 200, [place[at]] if at in place else []) for at in every]).reshape(2, 2, 3, 200, 200)
    file.write(data, ome=True, metadata={"axes": "TZCYX"}, **GRAY)
    name = file.images[0]["name"]
    for time, plane, channel in every:
        each = found(measured(file, image=name, time=time, plane=plane, objects={**OBJECTS, "channel": channel}))
        assert_at(each, [place[time, plane, channel]] if (time, plane, channel) in place else []) if len(each) else None
        assert len(each) == ((time, plane, channel) in place)


@pytest.mark.parametrize(
    ("asked", "expected"),
    [
        ({"image": "Other"}, (404, "not_found")),
        ({"channels": [1]}, (404, "not_found")),
        ({"objects": {**OBJECTS, "channel": 1}}, (404, "not_found")),
        ({"plane": 1}, (404, "not_found")),
        ({"part": 1}, (400, "bad_request")),
        ({"shape": box((500, 600), (0, 10))}, (400, "bad_request")),
        ({"shape": box((500, 600), (0, 10)), "exclude": True}, (400, "bad_request")),
        ({"shape": None}, (400, "bad_request")),
        ({"channels": []}, (400, "bad_request")),
        ({"channels": [0, 0]}, (400, "bad_request")),
        ({"exclude": 1}, (400, "bad_request")),
        ({"objects": {**OBJECTS, "width": [0, 10]}}, (400, "bad_request")),
        ({"objects": {**OBJECTS, "width": [10, 5]}}, (400, "bad_request")),
        ({"objects": {**OBJECTS, "width": [10]}}, (400, "bad_request")),
        ({"objects": {**OBJECTS, "width": [1, 1e308]}}, (400, "bad_request")),
        ({"objects": {**OBJECTS, "width": [3, 5]}}, (422, "unsupported")),
    ],
)
def test_a_question_that_does_not_fit(file: File, asked: dict[str, Any], expected: tuple[int, str]) -> None:
    file.write(picture(320, 420, GRID), **GRAY)
    assert refusal(file, **asked) == expected


def test_the_count_of_the_parts_takes_no_memory() -> None:
    """The file gives the sides of the image."""
    boxes: list[Box] = []

    def pixels(_level: int, _channel: int, box: Box) -> Array:
        boxes.append(box)
        return np.zeros((box.end_y - box.y, box.end_x - box.x), "u1")

    side = 1 << 40
    read = Read("measure", 1, None, channels=(0,), part=(1 << 30) + 2)
    about = InImage(Shape(((0, 0), (side, side)), True), exclude=False, objects=None)
    answer = json.loads(measure([(side, side)], 1, read, about, pixels))
    assert (answer["parts"], boxes) == (1 << 60, [Box(2048, 1024, 3072, 2048)])


def test_a_shape_beside_an_image_that_the_pixels_do_not_divide(file: File) -> None:
    file.write(picture(320, 421, GRID), **GRAY)
    asked = {"shape": box((421, 423), (0, 10)), "objects": {**OBJECTS, "width": [100, 200]}}
    for exclude in (False, True):
        assert refusal(file, **asked, exclude=exclude) == (400, "bad_request")


def test_more_numbers_than_an_answer_holds(monkeypatch: pytest.MonkeyPatch) -> None:
    """The reader knows the count of the numbers before it makes them."""
    monkeypatch.setattr("data_reader.measure.ANSWER_BYTES", 400)
    data = picture(320, 420, GRID)
    asked: list[int] = []

    def pixels(_level: int, channel: int, box: Box) -> Array:
        asked.append(channel)
        return data[box.y : box.end_y, box.x : box.end_x]

    about = InImage(Shape(((0, 0), (420, 320)), True), exclude=False, objects=ObjectsOf(0, (12, 32), False))
    with pytest.raises(ReadError) as refused:
        measure([(420, 320)], 2, Read("measure", 1, None, channels=(1, 2)), about, pixels)
    assert (refused.value.code, asked) == ("too-large", [0])


def test_an_image_of_colors(file: File) -> None:
    file.write(fields())
    assert refusal(file) == (422, "unsupported")
    file.write(np.stack([picture(320, 420, GRID)] * 3, axis=2), photometric="rgb")
    assert refusal(file) == (422, "unsupported")


def test_the_largest_part_with_a_crowd_fits_into_the_memory(file: File) -> None:
    side = 1024 + 2 * 4 * 95
    middles = [(x, y) for x in range(30, side - 30, 55) for y in range(30, side - 30, 55)]
    file.write(picture(side, side, middles, radius=24), tile=(256, 256), **GRAY)
    part = box((380, 1403), (380, 1403))
    [answer] = measured(file, shape=part, objects={**OBJECTS, "width": [1, 94.9]})
    assert len(answer["objects"]["each"]) == sum(380 <= x + 0.5 <= 1403 and 380 <= y + 0.5 <= 1403 for x, y in middles)
    assert (answer["parts"], answer["pixel"], answer["pixels"]) == (1, 1, 1023 * 1023)
