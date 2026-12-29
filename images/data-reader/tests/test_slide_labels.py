"""The label of a slide can have the name of a patient. No answer has the photo of the label, or the one of the whole slide with it."""

from typing import Any

import pytest
import tifffile

from tests.image_file import Array, File, assert_fields, fields
from tests.slide_kinds import leica

SCAN, LABEL, MACRO = fields(1200, 1500), fields(200, 190), fields(300, 900)
TILED = {"photometric": "rgb", "tile": (256, 256)}


def ome(file: File, images: list[tuple[str | None, Array, float | None]]) -> File:
    """Each image has a name, its pixels, and the micrometers of a pixel."""
    with tifffile.TiffWriter(file.path, ome=True) as out:
        for name, data, micrometers in images:
            size = {f"PhysicalSize{axis}": micrometers for axis in "XY"} if micrometers else {}
            out.write(data, photometric="rgb", metadata={"axes": "YXS", **({"Name": name} if name else {}), **size})
    return file


def names(file: File) -> list[str]:
    return [image["name"] for image in file.images]


@pytest.mark.parametrize("photos", [("label image", "macro image"), ("Label", "Overview"), ("slide.svs [label image]", "thumbnail")])
def test_the_names_of_the_photos_of_a_slide(file: File, photos: tuple[str, str]) -> None:
    ome(file, [(photos[0], LABEL, None), ("scan", SCAN, 0.5), (photos[1], MACRO, None)])
    assert names(file) == ["scan"]
    assert_fields(file.level(0, ())[0])
    for photo in photos:
        assert file.read(channels=(), image=photo).refusal == (404, "not_found")


def test_a_label_alone_in_its_file(file: File) -> None:
    assert ome(file, [("label image", LABEL, None)]).facts().refusal == (422, "unsupported")


def test_a_photo_with_no_name_beside_the_scan(file: File) -> None:
    """The size of a pixel tells a scan from a photo of the slide. With no size, the smaller image can be the label."""
    ome(file, [("a", SCAN, 0.5), ("b", LABEL, None), ("c", MACRO, 40), ("d", SCAN[:600], 0.5)])
    assert names(file) == ["a", "d"]


def test_a_photo_that_is_larger_than_the_scan(file: File) -> None:
    assert names(ome(file, [("a", LABEL, 0.5), ("b", SCAN, None)])) == ["a"]


def test_images_of_one_size_with_no_size_of_a_pixel(file: File) -> None:
    assert names(ome(file, [("a", SCAN, None), ("b", SCAN, None)])) == ["a", "b"]


def test_levels_that_are_images_of_their_own(file: File) -> None:
    ome(file, [("a", SCAN, None), ("b", SCAN[::2, ::2], None), ("c", LABEL, None)])
    assert names(file) == ["a", "b"]


def test_an_image_that_no_scanner_took_of_a_label(file: File) -> None:
    assert names(ome(file, [("label-free cells", SCAN, 0.5), ("labels", SCAN, 0.5)])) == ["label-free cells", "labels"]


def test_photos_that_are_pages_of_a_plain_tiff(file: File) -> None:
    with tifffile.TiffWriter(file.path) as out:
        out.write(SCAN, metadata=None, **TILED)
        out.write(LABEL, photometric="rgb", metadata=None)
        out.write(MACRO, photometric="rgb", metadata=None)
    assert names(file) == ["Image 1"]


def test_the_photo_of_a_leica_slide(file: File) -> None:
    file.path.write_bytes(leica([SCAN], fields(300, 300)))
    assert names(file) == ["slide"]


@pytest.mark.parametrize("is_tiled", [True, False])
def test_a_page_with_other_proportions_is_no_level(file: File, is_tiled: bool) -> None:
    """The library takes each smaller page of a plain TIFF for a level. A page shows the smallest one first, and it would be the label."""
    how = TILED if is_tiled else {"photometric": "rgb"}
    with tifffile.TiffWriter(file.path) as out:
        out.write(SCAN, metadata=None, **how)
        out.write(MACRO, photometric="rgb", metadata=None, subfiletype=9)
        out.write(SCAN[::4, ::4], metadata=None, subfiletype=1, **how)
        out.write(LABEL, photometric="rgb", metadata=None, subfiletype=1)
    [image] = file.images
    assert image["levels"] == [{"width": 1500, "height": 1200}, {"width": 375, "height": 300}]
    # The smallest level of the answer comes from the last one of the file.
    for level in range(len(image["levels"])):
        assert_fields(file.level(level, ())[0])


def test_a_label_with_the_proportions_of_the_scan(file: File) -> None:
    """A scanner writes each level in tiles, and a photo of the slide in strips."""
    with tifffile.TiffWriter(file.path) as out:
        out.write(SCAN, metadata=None, **TILED)
        out.write(fields(160, 200)[:, ::-1], photometric="rgb", metadata=None, subfiletype=1)
    [image] = file.images
    assert image["levels"][:2] == [{"width": 1500, "height": 1200}, {"width": 750, "height": 600}]


def test_a_photo_that_only_its_mark_tells(file: File) -> None:
    with tifffile.TiffWriter(file.path) as out:
        out.write(SCAN, photometric="rgb", metadata=None)
        out.write(SCAN[::4, ::4][:, ::-1], photometric="rgb", metadata=None, subfiletype=9)
    [image] = file.images
    assert image["levels"][1] == {"width": 750, "height": 600}


def test_a_level_that_is_smaller_than_one_tile(file: File) -> None:
    with tifffile.TiffWriter(file.path) as out:
        out.write(SCAN, metadata=None, **TILED)
        out.write(SCAN[::8, ::8], metadata=None, subfiletype=1, **TILED)
    [image] = file.images
    assert [level["width"] for level in image["levels"]] == [1500, 188]


@pytest.mark.parametrize("photo", ["proportions", "mark", "strips"])
def test_a_photo_that_a_file_calls_a_level(file: File, photo: str) -> None:
    """The file says which page is a level, and the rule for a plain TIFF holds here too."""
    pixels = LABEL if photo == "proportions" else fields(300, 375)[:, ::-1]
    how: dict[str, Any] = {"photometric": "rgb"} if photo == "strips" else {"photometric": "rgb", "tile": (64, 64)}
    size = {"PhysicalSizeX": 0.5, "PhysicalSizeY": 0.5}
    with tifffile.TiffWriter(file.path, ome=True) as out:
        out.write(SCAN, subifds=2, metadata={"axes": "YXS", "Name": "scan", **size}, **TILED)
        out.write(pixels, subfiletype=9 if photo == "mark" else 1, **how)
        out.write(SCAN[::8, ::8], subfiletype=1, **TILED)
    [image] = file.images
    assert image["levels"] == [{"width": 1500, "height": 1200}, {"width": 188, "height": 150}]
    for level in range(len(image["levels"])):
        assert_fields(file.level(level, ())[0])


def test_an_image_that_only_its_mark_tells(file: File) -> None:
    size = {"PhysicalSizeX": 0.5, "PhysicalSizeY": 0.5}
    with tifffile.TiffWriter(file.path, ome=True) as out:
        for name, data, mark in (("a", SCAN, 0), ("b", MACRO, 9)):
            out.write(data, photometric="rgb", subfiletype=mark, metadata={"axes": "YXS", "Name": name, **size})
    assert names(file) == ["a"]


@pytest.mark.parametrize("size", [(4000, 1251), (1251, 4000)])
def test_a_level_whose_sides_a_scanner_cut(file: File, size: tuple[int, int]) -> None:
    """A scanner leaves the last part of a pixel out. The longer side can then miss more than two pixels of the exact proportions."""
    height, width = size
    with tifffile.TiffWriter(file.path) as out:
        out.write(fields(height, width), metadata=None, **TILED)
        out.write(fields(height // 4, width // 4), metadata=None, subfiletype=1, **TILED)
    [image] = file.images
    assert image["levels"][1] == {"width": width // 4, "height": height // 4}
