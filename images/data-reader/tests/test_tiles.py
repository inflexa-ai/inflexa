"""The viewer of images. Each picture is known, because the test writes it with `tifffile`, a second library."""

import struct
from typing import Any

import numpy as np
import pytest
import tifffile
from PIL import Image as Picture

from tests.image_file import GRAY, TILE, File, assert_fields, fields, picture

COMPRESSIONS = (None, "lzw", "deflate", "packbits", "zstd", "webp", "jpeg2000", "aperio_jp2000_rgb", "jpegxl", "jpeg")
WIDTH, HEIGHT = 700, 600


def test_an_ome_tiff_with_channels_planes_and_times(file: File) -> None:
    data = np.stack([picture(40, 50, seed=at) for at in range(4 * 5 * 3)]).reshape(4, 5, 3, 40, 50)
    about = {"axes": "TZCYX", "Channel": {"Name": ["DAPI", "CD3", "Ki67"]}, "PhysicalSizeX": 0.5, "PhysicalSizeY": 0.5, "Name": "Slide A"}
    file.write(data, ome=True, metadata=about, compression="deflate", **GRAY)
    channels = [{"name": name, "range": None} for name in ("DAPI", "CD3", "Ki67")]
    assert file.images == [
        {
            "name": "Slide A",
            "kind": "image",
            "levels": [{"width": 50, "height": 40}],
            "tileSize": TILE,
            "micrometers": 0.5,
            "planes": 5,
            "times": 4,
            "pixels": {"kind": "channels", "type": "u2", "channels": channels},
        }
    ]
    for time, plane in ((0, 0), (3, 1), (1, 4)):
        second, zeroth = file.level(channels=(2, 0), time=time, plane=plane)
        np.testing.assert_array_equal(second, data[time, plane, 2])
        np.testing.assert_array_equal(zeroth, data[time, plane, 0])


@pytest.mark.parametrize("axes", ["CTZYX", "ZCTYX", "TCZYX"])
def test_another_order_of_the_axes(file: File, axes: str) -> None:
    sizes = [{"C": 3, "T": 2, "Z": 4}[axis] for axis in axes[:3]]
    data = np.stack([picture(20, 30, seed=at) for at in range(24)]).reshape(*sizes, 20, 30)
    file.write(data, ome=True, metadata={"axes": axes}, **GRAY)
    [image] = file.images
    assert (image["planes"], image["times"], len(image["pixels"]["channels"])) == (4, 2, 3)
    place = {"C": 2, "T": 1, "Z": 3}
    [values] = file.level(channels=(2,), time=1, plane=3)
    np.testing.assert_array_equal(values, data[tuple(place[axis] for axis in axes[:3])])


def test_a_hyperstack_of_imagej(file: File) -> None:
    data = np.stack([picture(20, 30, seed=at) for at in range(24)]).reshape(2, 4, 3, 20, 30)
    file.write(data, imagej=True, metadata={"axes": "TZCYX"})
    [image] = file.images
    assert (image["planes"], image["times"], len(image["pixels"]["channels"])) == (4, 2, 3)
    np.testing.assert_array_equal(file.level(channels=(1,), time=1, plane=2)[0], data[1, 2, 1])


def test_two_images_with_one_name(file: File) -> None:
    first, second = picture(40, 50), fields(60, 300)
    with tifffile.TiffWriter(file.path, ome=True) as out:
        out.write(first, metadata={"Name": "A"}, **GRAY)
        out.write(second, metadata={"Name": "A"}, photometric="rgb")
    names = [image["name"] for image in file.images]
    assert names == ["A", "A (2)"]
    np.testing.assert_array_equal(file.level(at=0)[0], first)
    assert_fields(file.level(at=1, channels=())[0])


def test_the_slide_of_an_svs_file(file: File) -> None:
    slide = np.tile(fields(300, 1200), (3, 1, 1))
    name = "Aperio Image Library v11.2.1\r\n1200x900 [0,0 1200x900] (240x240)"
    with tifffile.TiffWriter(file.path) as out:
        settings: dict[str, Any] = {"photometric": "rgb", "metadata": None, "compression": "jpeg"}
        out.write(slide, tile=(240, 240), description=f"{name} JPEG/RGB Q=70|AppMag = 20|MPP = 0.499", **settings)
        out.write(slide[::4, ::4], rowsperstrip=16, description=f"{name} -> 300x225 - |AppMag = 20|MPP = 0.499", **settings)
        out.write(slide[::4, ::4], tile=(240, 240), description=f"{name} -> 300x225 JPEG/RGB Q=70", **settings)
        out.write(slide[:200, :100], subfiletype=1, description="Aperio Image Library v11.2.1\r\nlabel 100x200", **settings)
        out.write(slide[:100, :200], subfiletype=9, description="Aperio Image Library v11.2.1\r\nmacro 200x100", **settings)
    [image] = file.images
    assert (image["kind"], image["micrometers"], image["pixels"]) == ("image", 0.499, {"kind": "color"})
    assert image["levels"] == [{"width": 1200, "height": 900}, {"width": 300, "height": 225}]
    for level in (0, 1):
        assert_fields(file.level(level, channels=())[0])


@pytest.mark.parametrize(
    ("settings", "micrometers"),
    [
        ({"resolution": (20_000, 20_000), "resolutionunit": "CENTIMETER"}, 0.5),
        ({"resolution": (72, 72), "resolutionunit": "INCH"}, None),
        ({"resolution": (20_000, 10_000), "resolutionunit": "CENTIMETER"}, None),
        ({"resolution": (20_000, 19_810), "resolutionunit": "CENTIMETER"}, 0.5),
        ({"resolution": (20_000, 19_700), "resolutionunit": "CENTIMETER"}, None),
        ({"ome": True, "metadata": {"axes": "YX", "PhysicalSizeX": 0.5, "PhysicalSizeY": 0.75}}, None),
        ({"ome": True, "metadata": {"axes": "YX"}}, None),
        ({}, None),
    ],
)
def test_the_size_of_a_pixel(file: File, settings: dict[str, Any], micrometers: float | None) -> None:
    [image] = file.write(picture(20, 30), **settings, **GRAY).images
    assert image["micrometers"] == micrometers


def test_a_file_with_its_own_levels(file: File) -> None:
    data = np.stack([picture(1200, 1300, seed=at) for at in range(2)])
    with tifffile.TiffWriter(file.path, ome=True) as out:
        out.write(data, subifds=2, tile=(256, 256), metadata={"axes": "CYX"}, compression="lzw", **GRAY)
        for step in (2, 4):
            out.write(data[:, ::step, ::step], subfiletype=1, tile=(256, 256), compression="lzw", **GRAY)
    [image] = file.images
    assert image["levels"] == [{"width": 1300 // step, "height": 1200 // step} for step in (1, 2, 4)]
    for level, step in enumerate((1, 2, 4)):
        np.testing.assert_array_equal(file.level(level, channels=(1,))[0], data[1, ::step, ::step])


def test_a_tile_at_the_edge(file: File) -> None:
    data = picture(HEIGHT, WIDTH)
    answer = file.write(data, **GRAY).read([[1, 1], [0, 1]])
    assert answer.json["tiles"] == [{"width": 188, "height": 88}, {"width": 512, "height": 88}]
    np.testing.assert_array_equal(answer.arrays["0/0"].reshape(88, 188), data[512:, 512:])


def test_more_tiles_than_an_answer_holds(file: File) -> None:
    data = np.stack([picture(1536, 2048, seed=at) for at in range(2)])
    file.write(data, **GRAY, planarconfig="separate")
    places = [[column, row] for row in range(3) for column in range(4)]
    before = file.reader.next_line()
    first = file.read(places)
    assert len(first.json["tiles"]) == 9
    assert file.reader.line(before)["answer_bytes"] <= 5_000_000
    rest = file.read(places[9:])
    assert len(rest.json["tiles"]) == 3
    for (column, row), values in zip(places, [*first.arrays.values(), *rest.arrays.values()], strict=True):
        np.testing.assert_array_equal(
            values.reshape(TILE, TILE), data[0, row * TILE : (row + 1) * TILE, column * TILE : (column + 1) * TILE]
        )


def test_one_tile_that_is_too_large(file: File) -> None:
    data = np.stack([picture(512, 512, seed=at) for at in range(10)])
    file.write(data, ome=True, metadata={"axes": "CYX"}, **GRAY)
    assert file.read(channels=tuple(range(9)), image="Image0").status == 200
    assert file.read(channels=tuple(range(10)), image="Image0").refusal == (422, "too-large")


@pytest.mark.parametrize(
    "asked",
    [
        {"image": "Image 2"},
        {"level": 2},
        {"plane": 1},
        {"time": 1},
        {"channels": (1,)},
        {"channels": ()},
        {"places": [[0, 0], [2, 0]]},
        {"places": [[0, 2]]},
    ],
)
def test_a_place_that_the_image_does_not_have(file: File, asked: dict[str, Any]) -> None:
    file.write(picture(HEIGHT, WIDTH), **GRAY)
    assert file.read(level=1).status == 200
    assert file.read(**asked).refusal == (404, "not_found")


@pytest.mark.parametrize(
    "asked",
    [
        {"level": -1},
        {"plane": 0.5},
        {"time": None},
        {"image": 1},
        {"channels": 0},
        {"channels": [0, 0]},
        {"channels": list(range(101))},
        {"tiles": []},
        {"tiles": [[0, 0]] * 101},
        {"tiles": [[0]]},
        {"tiles": [[0, -1]]},
        {"tiles": [0, 0]},
        {"more": 1},
    ],
)
def test_a_read_of_another_form(file: File, asked: dict[str, Any]) -> None:
    file.write(picture(20, 30), **GRAY)
    whole = {"image": "Image 1", "level": 0, "plane": 0, "time": 0, "channels": [0], "tiles": [[0, 0]], **asked}
    assert file.reader.read(file.grant, "tiles", limit=1, **whole).refusal == (400, "bad_request")


def test_the_log_holds_no_name(file: File) -> None:
    data = np.stack([picture(1100, 600, seed=at) for at in range(2)])
    file.write(data, ome=True, metadata={"axes": "CYX", "Name": "Secret image", "Channel": {"Name": ["Secret A", "Secret B"]}}, **GRAY)
    before = file.reader.next_line()
    file.facts()
    file.read(image="Secret image", level=2)
    lines = [file.reader.line(before), file.reader.line(before + 1)]
    assert [(line["format"], line["layout"], line["result"]) for line in lines] == [
        ("ome-tiff", "strips", "ok"),
        ("ome-tiff", "made", "ok"),
    ]
    assert "Secret" not in str(lines)


def test_a_channel_of_an_image_of_colors(file: File) -> None:
    file.write(fields(), photometric="rgb")
    assert file.read(channels=(0,)).refusal == (404, "not_found")
    assert file.read(channels=()).status == 200


def test_a_read_of_another_viewer(file: File) -> None:
    file.write(picture(20, 30), **GRAY)
    assert file.reader.read(file.grant, "column", column="x").refusal == (404, "not_found")
    file.path = file.path.with_name("by_cell.h5ad")
    assert file.read().refusal == (404, "not_found")


@pytest.mark.parametrize("order", ["<", ">"])
@pytest.mark.parametrize("large", [False, True])
@pytest.mark.parametrize("kind", ["u1", "u2", "i1", "i2", "u4", "i4", "f2", "f4", "f8"])
def test_each_type_of_a_number(file: File, kind: str, large: bool, order: str) -> None:
    data = picture(60, 70, kind)
    if data.dtype.kind in "if":
        data = data - np.array(64, kind)
    if kind in ("u4", "i4", "f8"):
        data = data * np.array(1_000_001, kind)
    file.write(data, bigtiff=large, byteorder=order, **GRAY)
    [image] = file.images
    assert image["pixels"]["type"] == (kind if kind in ("u1", "u2") else "f4")
    np.testing.assert_array_equal(file.level()[0], data.astype("f4") if kind not in ("u1", "u2") else data)


def test_sizes_with_8_bytes(file: File) -> None:
    """Bio-Formats writes a BigTIFF with big-endian numbers, and gives the sizes 8 bytes."""
    long, short, pixels = 16, 3, 400
    sizes = {256: (long, 8), 257: (long, 8), 273: (long, pixels), 278: (long, 8), 279: (long, 64)}
    tags = {**sizes, 258: (short, 8), 259: (short, 1), 262: (short, 1), 277: (short, 1)}
    forms = {long: ">Q", short: ">H6x"}
    entries = [struct.pack(">HHQ", tag, form, 1) + struct.pack(forms[form], value) for tag, (form, value) in sorted(tags.items())]
    page = b"MM\0+" + struct.pack(">HHQQ", 8, 0, 16, len(tags)) + b"".join(entries) + bytes(8)
    file.path.write_bytes(page.ljust(pixels, b"\0") + bytes(range(64)))
    np.testing.assert_array_equal(file.level()[0].ravel(), np.arange(64))


@pytest.mark.parametrize("compression", COMPRESSIONS)
@pytest.mark.parametrize("order", ["<", ">"])
def test_a_known_color(file: File, compression: str | None, order: str) -> None:
    file.write(fields(), photometric="rgb", compression=compression, byteorder=order)
    assert file.images[0]["pixels"] == {"kind": "color"}
    assert_fields(file.level(channels=())[0])


def test_colors_with_transparency(file: File) -> None:
    opaque = np.dstack([fields(), np.zeros((256, 384), "u1")])
    file.write(opaque, photometric="rgb", extrasamples=["unassalpha"])
    assert_fields(file.level(channels=())[0])


def test_colors_with_16_bits(file: File) -> None:
    data = fields().astype("u2") * 257
    file.write(data, photometric="rgb")
    [image] = file.images
    assert [channel["name"] for channel in image["pixels"]["channels"]] == ["Red", "Green", "Blue"]
    assert image["pixels"]["type"] == "u2"
    for at, values in enumerate(file.level(channels=(0, 1, 2))):
        np.testing.assert_array_equal(values, data[..., at])


@pytest.mark.parametrize(
    "settings",
    [
        {"photometric": "miniswhite"},
        {"photometric": "palette", "colormap": np.zeros((3, 256), "u2")},
    ],
)
def test_colors_that_the_reader_does_not_know(file: File, settings: dict[str, Any]) -> None:
    assert file.write(picture(20, 30, "u1"), **settings).facts().refusal == (422, "unsupported")


@pytest.mark.parametrize(("photometric", "samples"), [("separated", 4), ("cielab", 3)])
def test_colors_of_a_print(file: File, photometric: str, samples: int) -> None:
    data = np.dstack([picture(20, 30, "u1")] * samples)
    assert file.write(data, photometric=photometric).facts().refusal == (422, "unsupported")


@pytest.mark.parametrize("photometric", ["rgb", "ycbcr"])
def test_the_older_jpeg_2000_of_aperio(file: File, photometric: str) -> None:
    """Its pixels are YCbCr, whatever the file says about its colors."""
    data = np.asarray(Picture.fromarray(fields()).convert("YCbCr"))
    file.write(data, photometric=photometric, compression="aperio_jp2000_ycbc")
    assert_fields(file.level(channels=())[0])


def test_the_colors_of_jpeg_with_no_jpeg(file: File) -> None:
    assert file.write(fields(), photometric="ycbcr").facts().refusal == (422, "unsupported")


def test_a_plane_with_other_colors_in_one_image(file: File) -> None:
    """The text of the file says that both pages are planes of one image. In the second one, 0 is white."""
    data = np.stack([picture(20, 30, seed=at) for at in range(2)])
    file.write(data, ome=True, metadata={"axes": "ZYX"}, **GRAY)
    with tifffile.TiffFile(file.path) as made:
        text = made.ome_metadata
    assert text
    with tifffile.TiffWriter(file.path) as out:
        out.write(data[0], photometric="minisblack", description=text.encode(), metadata=None)
        out.write(data[1], photometric="miniswhite", metadata=None)
    assert file.facts().refusal == (422, "unsupported")


def test_a_kind_of_tiff_that_has_no_test(file: File) -> None:
    """The scanner of Ventana stores tiles that overlap, and the library gives them side by side."""
    about = b'<iScan Magnification="40" ScanRes="0.25"/>'
    file.write(picture(256, 256), tile=(256, 256), description="level=0 mag=40", extratags=[(700, 1, len(about), about, True)], **GRAY)
    assert file.facts().refusal == (422, "unsupported")


def test_planes_in_another_file(file: File) -> None:
    """The planes of this file open, and a read of the other ones is refused."""
    data = np.stack([picture(20, 30, seed=at) for at in range(2)])
    file.write(data, ome=True, metadata={"axes": "CYX"}, **GRAY)
    with tifffile.TiffFile(file.path) as made:
        text = made.ome_metadata
    assert text
    here, there = (
        f'<TiffData FirstC="{at}" IFD="0" PlaneCount="1"><UUID FileName="{name}">urn:uuid:{at}</UUID></TiffData>'
        for at, name in enumerate((file.path.name, "other.ome.tif"))
    )
    split = text.replace('<TiffData IFD="0" PlaneCount="2"/>', here + there)
    assert split != text
    file.write(data[0], description=split.encode(), **GRAY)
    [image] = file.images
    np.testing.assert_array_equal(file.level()[0], data[0])
    assert file.read(channels=(1,), image=image["name"]).refusal == (422, "unsupported")
