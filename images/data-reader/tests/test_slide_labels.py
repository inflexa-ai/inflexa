"""The label of a slide can have the name of a patient. No answer has the photo of the label, or the one of the whole slide with it."""

import struct
from typing import Any

import numpy as np
import pytest
import tifffile

from tests.image_file import Array, File, assert_fields, fields
from tests.microscope_file import Series, lif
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


def test_a_smaller_image_with_the_proportions_of_the_scan(file: File) -> None:
    """No link in the file says that it is a level, thus it can be a photo."""
    ome(file, [("a", SCAN, None), ("b", SCAN[::2, ::2], None), ("c", SCAN[::4, ::4], 20)])
    assert names(file) == ["a"]


@pytest.mark.parametrize("name", ["label image", None])
def test_a_label_with_a_plane_for_each_color(file: File, name: str | None) -> None:
    with tifffile.TiffWriter(file.path, ome=True) as out:
        out.write(SCAN, photometric="rgb", metadata={"axes": "YXS", "Name": "a", "PhysicalSizeX": 0.5, "PhysicalSizeY": 0.5})
        named = {"Name": name} if name else {}
        out.write(np.moveaxis(LABEL, 2, 0), photometric="rgb", planarconfig="separate", metadata={"axes": "SYX", **named})
    assert names(file) == ["a"]


def test_a_photo_in_a_lif(file: File) -> None:
    stain = np.zeros((2, 1, 1, 60, 70), "u1")
    images = [Series("a", stain, ("Green", "Red")), Series("Macro", stain, ("Green", "Red")), Series("Overview", LABEL[None, None, None])]
    file.path.write_bytes(lif(images))
    assert [name.rpartition("/")[2] for name in names(file)] == ["a", "Macro"]


def test_a_stain_with_a_name_of_a_photo(file: File) -> None:
    """Such an image has more than one channel and no colors."""
    file.write(np.zeros((2, 600, 700), "u2"), photometric="minisblack", metadata={"axes": "CYX", "Name": "Overview"}, ome=True)
    assert names(file) == ["Overview"]


def test_a_mark_on_another_plane(file: File) -> None:
    """The file names the page of a level only for the first plane, and each plane has its own."""
    with tifffile.TiffWriter(file.path) as out:
        for _ in range(2):
            out.write(SCAN, metadata=None, **TILED)
        for mark in (1, 9):
            out.write(SCAN[::4, ::4], metadata=None, subfiletype=mark, **TILED)
        for _ in range(2):
            out.write(SCAN[::8, ::8], metadata=None, subfiletype=1, **TILED)
    [image] = file.images
    assert (image["planes"], {level["width"] for level in image["levels"]}) == (2, {1500, 188})


def test_a_mark_on_another_plane_of_the_full_image(file: File) -> None:
    file.write(np.stack([SCAN] * 2), photometric="rgb", subfiletype=2, metadata={"axes": "ZYXS", "Name": "a"}, ome=True)
    assert names(file) == ["a"]
    with tifffile.TiffFile(file.path, mode="r+b") as made:
        made.pages[1].tags["NewSubfileType"].overwrite(9)
    assert file.facts().refusal == (422, "unsupported")


def stack(file: File, images: int = 1) -> File:
    """An image of three channels. Each channel has its own page for the level, and only the one of the first channel is in the list."""
    with tifffile.TiffWriter(file.path, ome=True) as out:
        for name in ("a", "b")[:images]:
            planes = np.stack([SCAN[..., 0]] * 3)
            how: dict[str, Any] = {"photometric": "minisblack", "tile": (256, 256)}
            out.write(planes, subifds=1, subfiletype=2, metadata={"axes": "CYX", "Name": name}, **how)
            out.write(planes[:, ::4, ::4], subfiletype=1, **how)
    return file


def test_a_mark_on_the_level_of_another_channel(file: File) -> None:
    stack(file)
    with tifffile.TiffFile(file.path, mode="r+b") as made:
        made.pages[1].pages[0].tags["NewSubfileType"].overwrite(9)
    read = [file.read(level=1, channels=(channel,), image="a").refusal[0] for channel in range(3)]
    # The level of each channel is a page of its own, and the one with the mark never goes out.
    assert (read[0], read[1]) == (200, 422)
    assert [file.read(level=0, channels=(channel,), image="a").status for channel in range(3)] == [200] * 3


def test_a_damaged_level_of_a_label(file: File) -> None:
    """The label is out before the reader looks at its levels, thus the scan still opens."""
    with tifffile.TiffWriter(file.path, ome=True) as out:
        for name, data in (("scan", SCAN), ("label image", LABEL)):
            out.write(data, subifds=1, photometric="rgb", metadata={"axes": "YXS", "Name": name})
            out.write(data[::2, ::2], subfiletype=1, photometric="rgb")
    with tifffile.TiffFile(file.path) as made:
        entry = made.pages[1].pages[0].tags["RowsPerStrip"].offset
    with file.path.open("r+b") as out_again:
        # Two numbers where a page has one.
        out_again.seek(entry + 4)
        out_again.write(struct.pack("<I", 2))
    assert names(file) == ["scan"]


def test_a_photo_that_only_a_copy_of_its_full_image_tells(file: File) -> None:
    size = {"PhysicalSizeX": 0.5, "PhysicalSizeY": 0.5}
    with tifffile.TiffWriter(file.path, ome=True) as out:
        for name, data, mark in (("a", SCAN, 1), ("b", MACRO, 9)):
            out.write(data, subifds=1, photometric="rgb", metadata={"axes": "YXS", "Name": name, **size})
            out.write(data, subfiletype=mark, **TILED)
    assert names(file) == ["a"]
    assert file.read(channels=(), image="b").refusal == (404, "not_found")


def test_a_mark_on_the_copy_of_the_full_image_of_another_channel(file: File) -> None:
    """The library gives such a copy as a level of its own, and the full image always comes from its first page."""
    how: dict[str, Any] = {"photometric": "minisblack", "tile": (256, 256)}
    planes = np.stack([SCAN[:600, :700, 0]] * 3)
    with tifffile.TiffWriter(file.path, ome=True) as out:
        out.write(planes, subifds=1, metadata={"axes": "CYX", "Name": "a"}, **how)
        out.write(255 - planes, subfiletype=1, **how)
    with tifffile.TiffFile(file.path, mode="r+b") as made:
        made.pages[1].pages[0].tags["NewSubfileType"].overwrite(9)
    for channel in range(3):
        assert np.array_equal(file.level(0, (channel,))[0], planes[channel])
    assert [file.read(level=1, channels=(channel,), image="a").refusal[0] for channel in range(2)] == [200, 422]


def test_a_page_that_two_images_share(file: File) -> None:
    """The library lists the page for the first image only, and the second image starts with it."""
    stack(file, images=2)
    with tifffile.TiffFile(file.path, mode="r+b") as made:
        text = made.ome_metadata
        assert text and 'IFD="3"' in text
        made.pages[0].tags["ImageDescription"].overwrite(text.replace('IFD="3"', 'IFD="1"'))
        made.pages[1].tags["NewSubfileType"].overwrite(9)
    assert file.facts().refusal == (422, "unsupported")


def test_a_list_of_levels_that_readers_can_understand_in_two_ways(file: File) -> None:
    """A classic TIFF has no places of 8 bytes."""
    stack(file)
    with tifffile.TiffFile(file.path) as made:
        entry = made.pages[1].tags["SubIFDs"].offset
    with file.path.open("r+b") as out:
        out.seek(entry + 2)
        out.write(struct.pack("<H", 16))
    assert file.facts().refusal == (422, "unsupported")


def test_a_plate_with_many_images_of_one_size(file: File) -> None:
    """The rule looks at each page one time. One look for each image took longer than a read can."""
    with tifffile.TiffWriter(file.path, ome=True) as out:
        for well in range(384):
            out.write(np.zeros((80, 16, 16), "u1"), photometric="minisblack", metadata={"axes": "ZYX", "Name": f"well {well}"})
    assert len(names(file)) == 384


def test_a_full_image_whose_tiles_are_in_a_smaller_page(file: File) -> None:
    """The first level is a copy of the full image in tiles, thus the photo in strips is no level."""
    size = {"PhysicalSizeX": 0.5, "PhysicalSizeY": 0.5}
    with tifffile.TiffWriter(file.path, ome=True) as out:
        out.write(SCAN, subifds=2, photometric="rgb", metadata={"axes": "YXS", "Name": "scan", **size})
        out.write(SCAN, subfiletype=1, **TILED)
        # A page with the sides of a level, and with the colors in another order.
        out.write(SCAN[::4, ::4, ::-1], subfiletype=1, photometric="rgb")
    [image] = file.images
    assert 750 in {level["width"] for level in image["levels"]}
    for level in range(len(image["levels"])):
        assert_fields(file.level(level, ())[0])


def test_a_full_image_with_tiles_on_one_plane_only(file: File) -> None:
    with tifffile.TiffWriter(file.path) as out:
        out.write(SCAN, metadata=None, photometric="rgb")
        out.write(SCAN, metadata=None, **TILED)
        for _ in range(2):
            out.write(SCAN[::4, ::4], metadata=None, photometric="rgb", subfiletype=1)
    assert {level["width"] for image in file.images for level in image["levels"]} == {1500, 750, 375}
    assert all(image["levels"][1]["width"] == 750 for image in file.images)


def test_a_level_of_another_channel_with_another_size(file: File) -> None:
    """The library refuses it, thus the proportions hold for each plane."""
    stack(file)
    with tifffile.TiffFile(file.path, mode="r+b") as made:
        made.pages[1].pages[0].tags["ImageWidth"].overwrite(300)
    assert file.read(level=1, channels=(0,), image="a").status == 200
    assert file.read(level=1, channels=(1,), image="a").refusal == (422, "unsupported")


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
