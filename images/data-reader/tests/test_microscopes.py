"""The files of microscope vendors in the viewer of images. The pixels are known, because the tests make the files."""

import io
import re
import struct
from typing import Any

import numpy as np
import pytest
import tifffile
from PIL import Image as Picture

from tests.image_file import COLORS, TILE, Array, File, assert_fields, fields, picture
from tests.microscope_file import BGR24, BGR48, FLOAT, GRAY8, GRAY16, PLANES, POSITIONS, TIMES, Block, Series, czi, lif, nd2

C = {"C": (0, 1)}
UNSUPPORTED, TOO_LARGE = (422, "unsupported"), (422, "too-large")


def gray(data: Array, x: int = 0, y: int = 0, scale: int = 1, part: int = 0, dims: dict[str, tuple[int, int]] | None = None) -> Block:
    kind = {1: GRAY8, 2: GRAY16}[data.itemsize]
    return Block(data.tobytes(), kind, x, y, data.shape[1], data.shape[0], {**C, **(dims or {})}, scale=scale, part=part)


def names(image: dict[str, Any]) -> list[str]:
    return [channel["name"] for channel in image["pixels"]["channels"]]


def test_a_czi_with_two_scenes(file: File) -> None:
    whole = {(s, t, z): picture(700, 600, seed=100 * s + 10 * t + z) for s in range(2) for t in range(3) for z in range(4)}
    blocks = []
    for (s, t, z), data in whole.items():
        place = {"S": (s, 1), "T": (t, 1), "Z": (z, 1)}
        blocks.append(gray(data, 10_000 * s, 500, dims=place))
        blocks.append(gray(data[::2, ::2], 10_000 * s, 500, scale=2, dims=place))
    scenes = "".join(f'<Scene Index="{at}" Name="{name}"/>' for at, name in enumerate(("B2", "B3")))
    distance = "".join(f'<Distance Id="{axis}"><Value>1.5E-07</Value></Distance>' for axis in "XY")
    about = (
        f"<Information><Image><Dimensions><S><Scenes>{scenes}</Scenes></S></Dimensions></Image></Information>"
        f"<Scaling><Items>{distance}</Items></Scaling>"
    )
    file.path.write_bytes(czi(blocks, about))
    images = file.images
    assert [image["name"] for image in images] == ["B2", "B3"]
    for image in images:
        assert (image["kind"], image["planes"], image["times"]) == ("image", 4, 3)
        assert image["levels"] == [{"width": 600, "height": 700}, {"width": 300, "height": 350}]
        assert image["micrometers"] == pytest.approx(0.15)
    np.testing.assert_array_equal(file.level(at=1, time=2, plane=3)[0], whole[1, 2, 3])
    np.testing.assert_array_equal(file.level(1, at=1, time=2, plane=3)[0], whole[1, 2, 3][::2, ::2])


def test_a_mosaic(file: File) -> None:
    """Four blocks beside each other. The microscope did not scan the last place."""
    whole = picture(800, 1000)
    whole[400:, 500:] = 0
    blocks = [
        gray(whole[y : y + 400, x : x + 500], x - 300, y - 200, dims={"M": (at, 1)})
        for at, (x, y) in enumerate([(0, 0), (500, 0), (0, 400)])
    ]
    file.path.write_bytes(czi(blocks))
    np.testing.assert_array_equal(file.level()[0], whole)
    assert file.images[0]["levels"][-1] == {"width": 500, "height": 400}


def test_an_nd2_with_positions(file: File) -> None:
    data = np.stack([picture(40, 50, seed=at) for at in range(3 * 4 * 5 * 2)]).reshape(60, 2, 40, 50).transpose(0, 2, 3, 1)
    loops = ((TIMES, 3), (POSITIONS, 4), (PLANES, 5))
    file.path.write_bytes(nd2(data, loops=loops, channels=(("GFP", 1), ("RFP", 1)), micrometers=0.65))
    images = file.images
    assert [image["name"] for image in images] == ["Place 1", "Place 2", "Place 3", "Place 4"]
    assert (images[2]["planes"], images[2]["times"], images[2]["micrometers"], names(images[2])) == (5, 3, 0.65, ["GFP", "RFP"])
    rfp, gfp = file.level(at=2, time=1, plane=4, channels=(1, 0))
    frame = data[(1 * 4 + 2) * 5 + 4]
    np.testing.assert_array_equal(rfp, frame[..., 1])
    np.testing.assert_array_equal(gfp, frame[..., 0])


def test_an_old_nd2(file: File) -> None:
    file.path.write_bytes(nd2(fields()[None, ..., ::-1], channels=(("Color", 3),), is_old=True))
    assert_fields(file.level(channels=())[0])


@pytest.mark.parametrize("compressed", [False, True])
def test_an_nd2_with_large_frames(file: File, compressed: bool) -> None:
    data = np.dstack([picture(1100, 1300, seed=at) for at in range(3)])
    file.path.write_bytes(nd2(data[None], compressed))
    for at, values in enumerate(file.level(channels=(0, 1, 2))):
        np.testing.assert_array_equal(values, data[..., at])


def test_a_lif_with_three_images(file: File) -> None:
    dyes = ("Blue", "Green", "Red", "Gray")
    made = [np.stack([picture(60, 70 + at, seed=100 * at + n) for n in range(4 * 2 * 3)]).reshape(4, 2, 3, 60, 70 + at) for at in range(3)]
    file.path.write_bytes(lif([Series(f"Series{at}", data, dyes) for at, data in enumerate(made)]))
    images = file.images
    assert [(image["planes"], image["times"], names(image)) for image in images] == [(3, 2, list(dyes))] * 3
    for at, data in enumerate(made):
        for channel, values in enumerate(file.level(at=at, time=1, plane=2, channels=(0, 1, 2, 3))):
            np.testing.assert_array_equal(values, data[channel, 1, 2])


@pytest.mark.parametrize("vendor", ["czi", "nd2"])
def test_colors_that_the_file_stores_blue_first(file: File, vendor: str) -> None:
    stored = fields()[..., ::-1]
    height, width = stored.shape[:2]
    made = czi([Block(stored.tobytes(), BGR24, 0, 0, width, height, C)]) if vendor == "czi" else nd2(stored[None], channels=(("Color", 3),))
    file.path.write_bytes(made)
    assert file.images[0]["pixels"] == {"kind": "color"}
    assert_fields(file.level(channels=())[0])


def test_the_other_types_of_a_czi(file: File) -> None:
    """The colors with 16 bits are stored blue first too."""
    colors = fields().astype("u2") * 257
    height, width = colors.shape[:2]
    file.path.write_bytes(czi([Block(colors[..., ::-1].tobytes(), BGR48, 0, 0, width, height, C)]))
    assert names(file.images[0]) == ["Red", "Green", "Blue"]
    for at, values in enumerate(file.level(channels=(0, 1, 2))):
        np.testing.assert_array_equal(values, colors[..., at])
    data = picture(40, 50, "f4") / 7
    file.path.write_bytes(czi([Block(data.tobytes(), FLOAT, 0, 0, 50, 40, C)]))
    np.testing.assert_array_equal(file.level()[0], data)


def test_the_colors_of_a_lif_are_channels(file: File) -> None:
    file.path.write_bytes(lif([Series("Colors", fields()[None, None, None])]))
    assert names(file.images[0]) == ["Red", "Green", "Blue"]
    for at, values in enumerate(file.level(channels=(0, 1, 2))):
        np.testing.assert_array_equal(values, fields()[..., at])


@pytest.mark.parametrize("vendor", ["czi", "nd2", "lif"])
def test_the_added_levels_and_tiles_that_are_far_apart(file: File, vendor: str) -> None:
    data = picture(2100, 2200)
    make = {
        "czi": lambda: czi([gray(data)]),
        "nd2": lambda: nd2(data[None, ..., None]),
        "lif": lambda: lif([Series("A", data[None, None, None])]),
    }
    file.path.write_bytes(make[vendor]())
    [image] = file.images
    assert image["levels"][-1] == {"width": 275, "height": 263}
    whole = np.zeros((2104, 2200))
    whole[:2100] = data
    counts = np.zeros((2104, 2200))
    counts[:2100] = 1

    def squares(values: Array) -> Array:
        added: Array = values.reshape(263, 8, 275, 8).sum(axis=(1, 3))
        return added

    np.testing.assert_array_equal(file.level(3)[0], np.rint(squares(whole) / squares(counts)))
    answer = file.read([[4, 4], [0, 0]], image=image["name"])
    np.testing.assert_array_equal(answer.arrays["0/0"].reshape(52, 152), data[2048:, 2048:])
    np.testing.assert_array_equal(answer.arrays["1/0"].reshape(TILE, TILE), data[:TILE, :TILE])


def large(side: int = 8200) -> Array:
    return np.broadcast_to(np.arange(side, dtype="u2"), (side, side))


def test_a_large_image_beside_a_small_one(file: File) -> None:
    small = picture(40, 50)
    file.path.write_bytes(lif([Series("Tile scan", large()[None, None, None]), Series("Small", small[None, None, None])]))
    assert [len(image["levels"]) for image in file.images] == [6, 1]
    np.testing.assert_array_equal(file.level(at=1)[0], small)
    assert file.read(image=file.images[0]["name"]).refusal == TOO_LARGE


def test_only_a_large_image(file: File) -> None:
    """Each of the 3 channels fits, but the file stores them together."""
    frame = np.broadcast_to(np.zeros(1, "u2"), (1, 8192, 8192, 3))
    file.path.write_bytes(nd2(frame, compressed=True))
    before = file.reader.next_line()
    assert file.facts().refusal == TOO_LARGE
    # The packed frame alone has 1.7 MB.
    assert file.reader.line(before)["storage_bytes"] < 1_000_000


@pytest.mark.parametrize("vendor", ["lif", "nd2", "packed nd2"])
def test_a_plane_at_the_bound(file: File, vendor: str) -> None:
    data = np.random.default_rng(0).integers(0, 4096, (8192, 8192), "u2")
    file.path.write_bytes(lif([Series("A", data[None, None, None])]) if vendor == "lif" else nd2(data[None, ..., None], vendor != "nd2"))
    [image] = file.images
    answer = file.read([[15, 15], [0, 0]], image=image["name"])
    np.testing.assert_array_equal(answer.arrays["0/0"].reshape(TILE, TILE), data[-TILE:, -TILE:])
    np.testing.assert_array_equal(file.level(4)[0], np.rint(data.reshape(512, 16, 512, 16).mean(axis=(1, 3))))


def test_a_czi_with_many_blocks(file: File) -> None:
    """The library would look at the head of each block, and the reader would then fetch the whole file."""
    side, across = 388, 25
    block = picture(side, side).tobytes()
    blocks = (Block(block, GRAY16, side * (at % across), side * (at // across), side, side, C) for at in range(700))
    file.path.write_bytes(czi(blocks))
    before = file.reader.next_line()
    assert file.images[0]["levels"][0] == {"width": side * across, "height": side * 28}
    line = file.reader.line(before)
    assert line["storage_requests"] <= 10
    assert line["storage_bytes"] < 5_000_000


def test_a_block_in_another_file(file: File) -> None:
    data = picture(1000, 600)
    file.path.write_bytes(czi([gray(data[:512]), gray(data[512:], y=512, part=1)]))
    [image] = file.images
    np.testing.assert_array_equal(file.read(image=image["name"]).arrays["0/0"].reshape(TILE, TILE), data[:TILE, :TILE])
    assert file.read([[0, 1]], image=image["name"]).refusal == UNSUPPORTED


def test_a_channel_that_one_phase_does_not_have(file: File) -> None:
    data = [picture(40, 50, seed=at) for at in range(3)]
    blocks = [gray(data[0], dims={"H": (0, 1)}), gray(data[1], dims={"H": (0, 1), "C": (1, 1)}), gray(data[2], dims={"H": (1, 1)})]
    file.path.write_bytes(czi(blocks))
    whole, partial = file.images
    np.testing.assert_array_equal(file.level(channels=(1,))[0], data[1])
    assert whole["name"] != partial["name"]
    assert file.read(channels=(1,), image=partial["name"]).refusal == UNSUPPORTED


def test_a_frame_that_the_microscope_never_wrote(file: File) -> None:
    data = np.stack([picture(40, 50, seed=at) for at in range(2)])[..., None]
    file.path.write_bytes(nd2(data, uiSequenceCount=3))
    [image] = file.images
    assert image["times"] == 3
    np.testing.assert_array_equal(file.level(time=1)[0], data[1, ..., 0])
    assert file.read(time=2).refusal == UNSUPPORTED


def test_the_raw_times_of_single_photons(file: File) -> None:
    data = picture(40, 50)
    photons = Series("Lifetimes", data[None, None, None], is_photons=True)
    file.path.write_bytes(lif([photons, Series("Intensity", data[None, None, None])]))
    names_of_images = [image["name"] for image in file.images]
    assert [name.rsplit("/")[-1] for name in names_of_images] == ["Lifetimes", "Intensity"]
    assert file.read(image=names_of_images[0]).refusal == UNSUPPORTED
    np.testing.assert_array_equal(file.level(at=1)[0], data)


def test_a_lossy_nd2(file: File) -> None:
    file.path.write_bytes(nd2(picture(40, 50)[None, ..., None], eCompression=1))
    assert file.facts().refusal == UNSUPPORTED


@pytest.mark.parametrize("channels", [(("Color", 4),), (("Color", 3), ("DAPI", 1))])
def test_an_nd2_with_samples_that_the_reader_does_not_know(file: File, channels: tuple[tuple[str, int], ...]) -> None:
    """The library gives four samples in the order of the file, with blue first, and it does not say so."""
    file.path.write_bytes(nd2(np.dstack([fields(), fields()[..., 0]])[None], channels=channels))
    assert file.facts().refusal == UNSUPPORTED


def test_a_lif_with_channels_of_different_types(file: File) -> None:
    """The library reads each channel in the type of the first one."""
    data = np.stack([picture(40, 50, "u1", seed=at) for at in range(2)])[:, None, None]
    mixed = Series("Mixed", data, ("Green", "Red"), bits=(8, 16))
    file.path.write_bytes(lif([mixed, Series("Good", data, ("Green", "Red"))]))
    assert file.read(image=file.images[0]["name"]).refusal == UNSUPPORTED
    np.testing.assert_array_equal(file.level(at=1, channels=(1,))[0], data[1, 0, 0])


def test_the_log_holds_no_name_of_a_microscope(file: File) -> None:
    file.path.write_bytes(lif([Series("Secret image", picture(1100, 600)[None, None, None], ("Secret dye",))]))
    before = file.reader.next_line()
    name = file.images[0]["name"]
    assert "Secret image" in name
    file.read(image=name)
    lines = [file.reader.line(before), file.reader.line(before + 1)]
    assert [(line["format"], line["layout"], line["result"]) for line in lines] == [("lif", "planes", "ok")] * 2
    assert "Secret" not in str(lines)


def ndpi(file: File, levels: list[tuple[int, int]], has_marks: bool = True, rows_of_a_strip: int | None = None) -> None:
    """A slide with a red, a green, and a blue field, each level one JPEG picture. A part between two restart marks has 512 x 8 pixels."""
    width = 512 * len(COLORS)
    row = np.broadcast_to(np.repeat(COLORS, 512, axis=0), (8, width, 3))
    out = io.BytesIO()
    Picture.fromarray(np.ascontiguousarray(row)).save(out, "JPEG", quality=90, subsampling=0, restart_marker_blocks=64)
    made = out.getvalue()
    start = made.index(b"\xff\xda")
    start += 2 + struct.unpack_from(">H", made, start + 2)[0]
    parts = re.split(rb"\xff[\xd0-\xd7]", made[start:-2])
    assert len(parts) == len(COLORS)

    def level(columns: int, rows: int) -> tuple[bytes, list[int]]:
        head = bytearray(made[:start])
        struct.pack_into(">HH", head, head.index(b"\xff\xc0") + 5, 8 * rows, 512 * columns)
        body, places = head, []
        for at in range(columns * rows):
            places.append(len(body))
            body += parts[(at % columns) * len(parts) // columns] + bytes([0xFF, 0xD0 + at % 8])
        return bytes(body[:-2]) + b"\xff\xd9", places

    with tifffile.TiffWriter(file.path) as slide:
        for at, (columns, rows) in enumerate(levels):
            data, places = level(columns, rows)
            tags = [(65420, 3, 1, 1, True), (65421, 11, 1, 40.0 / 4**at, True), (65425, 4, 1, 0, True)]
            if has_marks:
                tags.append((65426, 4, len(places), places, True))
            slide.write(
                iter([data] if rows_of_a_strip is None else [data, data]),
                shape=(8 * rows, 512 * columns, 3),
                dtype="u1",
                photometric="ycbcr",
                compression="jpeg",
                rowsperstrip=rows_of_a_strip or 8 * rows,
                subsampling=(1, 1),
                metadata=None,
                software="NDP.scan",
                extratags=tags,
                resolution=(40_000 / 4**at, 40_000 / 4**at),
                resolutionunit="CENTIMETER",
            )


def test_a_large_level_of_a_hamamatsu_slide_in_one_picture(file: File) -> None:
    """The full image unpacks to 1.4 GB, more than a decoder has."""
    ndpi(file, [(42, 2688), (12, 672 + 96)])
    [image] = file.images
    assert image["levels"][0] == {"width": 21_504, "height": 21_504}
    assert (image["pixels"], image["micrometers"]) == ({"kind": "color"}, pytest.approx(0.25))
    answer = file.read([[3, 41], [20, 41], [40, 41]], (), image=image["name"])
    for at, color in enumerate(COLORS):
        tile = np.asarray(Picture.open(io.BytesIO(answer.arrays[f"{at}/0"].tobytes())))
        assert np.abs(tile.astype(int) - color).max() <= 6
    assert_fields(file.level(len(image["levels"]) - 1, channels=())[0])


def test_a_large_level_with_no_restart_marks(file: File) -> None:
    ndpi(file, [(42, 2688)], has_marks=False)
    assert file.facts().refusal == TOO_LARGE


def test_restart_marks_that_the_library_does_not_use(file: File) -> None:
    """With two strips the library unpacks a whole one."""
    ndpi(file, [(42, 2688), (3, 32)], rows_of_a_strip=8 * 1344)
    before = file.reader.next_line()
    assert file.facts().refusal == TOO_LARGE
    assert file.reader.line(before)["reason"] == "address_space"


@pytest.mark.parametrize("change", ["outside of the file", "two times"])
def test_restart_marks_that_the_library_cannot_read(file: File, change: str) -> None:
    """The library leaves such marks out, and it would unpack the whole picture."""
    ndpi(file, [(42, 2688), (3, 32)])
    whole = bytearray(file.path.read_bytes())
    at = whole.index(struct.pack("<HHI", 65426, 4, 42 * 2688))
    if change == "outside of the file":
        struct.pack_into("<I", whole, at + 8, len(whole) - 8)
    else:
        # The entry before the marks gets their number.
        struct.pack_into("<H", whole, at - 12, 65426)
    file.path.write_bytes(whole)
    assert file.facts().status == 422


def test_a_hamamatsu_slide_above_4_gib(file: File) -> None:
    ndpi(file, [(3, 32)])
    assert file.images
    with file.path.open("r+b") as out:
        out.truncate((4 << 30) + 1)
    assert file.facts().refusal == UNSUPPORTED
