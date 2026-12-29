"""The slides, the microscopes, and the gels that the reader opens beside the common formats."""

import numpy as np
import pytest

from tests.image_file import File, assert_fields, fields, picture
from tests.slide_kinds import gel, leica, lsm, qptiff

STACK = np.stack([np.stack([picture(600, 700, "u2", 10 * plane + channel) for channel in range(2)]) for plane in range(3)])


def test_an_lsm_with_channels(file: File) -> None:
    file.path.write_bytes(lsm(STACK, ["DAPI", "GFP"]))
    [image] = file.images
    assert [channel["name"] for channel in image["pixels"]["channels"]] == ["DAPI", "GFP"]
    assert (image["planes"], image["times"], image["micrometers"], image["pixels"]["type"]) == (3, 1, 0.25, "u2")
    assert image["levels"][0] == {"width": 700, "height": 600}
    for plane in range(3):
        for shown, stored in zip(file.level(0, (0, 1), plane=plane), STACK[plane], strict=True):
            np.testing.assert_array_equal(shown, stored)


def test_an_lsm_with_a_table_of_colors(file: File) -> None:
    """The microscope can store one channel with the colors of its screen. The numbers are the ones of the detector."""
    data = bytearray(lsm(STACK[:1, :1], ["Ch1"]))
    photometric = data.index(b"\x06\x01\x03\x00\x01\x00\x00\x00\x01")
    data[photometric + 8] = 3
    file.path.write_bytes(bytes(data))
    [shown] = file.level(0, (0,))
    np.testing.assert_array_equal(shown, STACK[0, 0])


def test_a_qptiff_with_filters(file: File) -> None:
    levels = [STACK[0], STACK[0][:, ::2, ::2]]
    file.path.write_bytes(qptiff(levels, ["DAPI", "Opal 520"]))
    [image] = file.images
    assert [channel["name"] for channel in image["pixels"]["channels"]] == ["DAPI", "Opal 520"]
    assert (image["levels"], image["micrometers"]) == ([{"width": 700, "height": 600}, {"width": 350, "height": 300}], 0.5)
    for at, level in enumerate(levels):
        for shown, stored in zip(file.level(at, (0, 1)), level, strict=True):
            np.testing.assert_array_equal(shown, stored)


def test_a_leica_slide(file: File) -> None:
    file.path.write_bytes(leica([fields(600, 900), fields(300, 450)]))
    [image] = file.images
    assert (image["name"], image["pixels"], image["micrometers"]) == ("slide", {"kind": "color"}, 0.5)
    assert image["levels"] == [{"width": 900, "height": 600}, {"width": 450, "height": 300}]
    for level in (0, 1):
        assert_fields(file.level(level, ())[0])


def test_a_gel(file: File) -> None:
    file.path.write_bytes(gel(STACK[0, 0]))
    [image] = file.images
    assert (image["name"], image["micrometers"], len(image["pixels"]["channels"])) == ("a gel", 100, 1)
    [shown] = file.level(0, (0,))
    np.testing.assert_array_equal(shown, STACK[0, 0])


@pytest.mark.parametrize(
    ("name", "data"),
    [
        ("lsm", lsm(STACK, ["DAPI", "GFP"])),
        ("qptiff", qptiff([STACK[0]], ["DAPI", "Opal 520"])),
        ("leica-scn", leica([fields(600, 900)])),
        ("biorad-scn", gel(STACK[0, 0])),
    ],
)
def test_the_log_names_the_kind(file: File, name: str, data: bytes) -> None:
    file.path.write_bytes(data)
    before = file.reader.next_line()
    assert file.facts().status == 200
    assert file.reader.line(before)["format"] == name


def test_a_gel_with_a_wrong_size(file: File) -> None:
    for size in ((4_000, 3_000), (100_000, 100_000)):
        file.path.write_bytes(gel(STACK[0, 0], size))
        assert file.facts().refusal[0] == 422
