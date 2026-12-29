"""The pictures that an agent sees: the channels of an image in one picture, and one slice of a volume. Pillow opens each one, `nibabel`
turns the volume to the axes of the patient."""

import gzip
import io
import zlib
from collections.abc import Iterator
from pathlib import Path
from typing import Any

import nibabel as nib
import numpy as np
import pytest
import tifffile
from PIL import Image as Picture

from tests.client import Answer, Reader
from tests.host import Host
from tests.image_file import GRAY, Array, File, assert_fields, fields
from tests.test_volumes import AFFINE, Volumes, save, slices

BAD, NOT_FOUND = (400, "bad_request"), (404, "not_found")
STACK = {**GRAY, "metadata": {"axes": "CYX"}, "imagej": True}
RED, GREEN, BLUE = "#ff0000", "#00ff00", "#0000ff"


def light(channel: int, color: str = RED, between: Any = (0, 1_000), ground: bool = False) -> dict[str, Any]:
    return {"channel": channel, "color": color, "range": between, "ground": ground}


def ask(file: File, channels: Any = (), box: Any = None, **asked: Any) -> Answer:
    whole = {"image": "Image 1", "plane": 0, "time": 0, "box": box, "channels": list(channels), **asked}
    return file.reader.read(file.grant, "picture", limit=1, **whole)


def shown(answer: Answer) -> Array:
    assert answer.status == 200, answer.json
    assert list(answer.arrays) == ["png"]
    drawn = Picture.open(io.BytesIO(answer.arrays["png"].tobytes()))
    assert (drawn.format, drawn.width, drawn.height) == ("PNG", answer.json["width"], answer.json["height"])
    return np.asarray(drawn).astype(int)


def parts(*columns: tuple[int, ...]) -> Array:
    """Four fields side by side, each one with a value for each channel."""
    return np.stack([np.repeat(np.repeat(np.array([one], "u2"), 64, axis=1), 192, axis=0) for one in columns])


def test_the_markers_add_up_and_the_nuclei_give_way(file: File) -> None:
    # The fields: nothing, only a nucleus, a nucleus with half of one marker, and both markers.
    file.write(
        parts((0, 1_000, 1_000, 0), (0, 0, 500, 1_000), (0, 0, 0, 500)), photometric="minisblack", metadata={"axes": "CYX"}, imagej=True
    )
    answer = ask(file, [light(0, BLUE, ground=True), light(1, RED), light(2, GREEN)])
    drawn = shown(answer)
    # The picture is as large as it can be with whole pixels.
    assert drawn.shape == (768, 1_024, 3)
    assert drawn[10, [100, 300, 600, 900]].tolist() == [[0, 0, 0], [0, 0, 255], [128, 0, 128], [255, 128, 0]]
    assert answer.json["box"] == {"x": [0, 256], "y": [0, 192]}
    assert (answer.json["pixel"], answer.json["ranges"]) == (0.25, [[0, 1_000]] * 3)
    # One channel alone, as a person judges a stain.
    assert shown(ask(file, [light(2, GREEN)]))[10, [100, 300, 600, 900]].tolist() == [[0, 0, 0]] * 3 + [[0, 128, 0]]


def test_a_part_of_a_large_image(file: File) -> None:
    y, x = np.mgrid[0:3_000, 0:5_000]
    image = (x // 10 + 1_000 * (y >= 1_500)).astype("u2")
    file.write(image, **GRAY, tile=(256, 256), compression="zlib")
    whole = ask(file, [light(0, "#ffffff", (0, 2_000))])
    assert (whole.json["width"], whole.json["height"]) == (1_024, 614)
    assert whole.json["pixel"] == pytest.approx(5_000 / 1_024)
    middles = (np.arange(1_024) + 0.5) * 5_000 / 1_024 / 10
    assert np.abs(shown(whole)[100, :, 0] - middles / 2_000 * 255).max() <= 1
    assert np.abs(shown(whole)[500, :, 0] - (middles + 1_000) / 2_000 * 255).max() <= 1
    # A box that goes over the edge ends there.
    part = ask(file, [light(0, "#ffffff", (0, 2_000))], {"x": [4_900.5, 9_000], "y": [1_400, 1_600]})
    assert part.json["box"] == {"x": [4_900, 5_000], "y": [1_400, 1_600]}
    drawn = shown(part)[..., 0]
    assert drawn.shape == (600, 300)
    assert np.array_equal(drawn, np.rint(np.kron(image[1_400:1_600, 4_900:], np.ones((3, 3))) / 2_000 * 255))


def test_the_range_that_nobody_gave(file: File) -> None:
    values = np.random.default_rng(3).permutation(np.arange(40_000)).reshape(200, 200).astype("u2")
    values[0, 0] = 65_535
    file.write(values, **GRAY)
    ranges = ask(file, [light(0, RED, None)]).json["ranges"]
    held = np.sort(values.ravel())
    assert ranges == [[held[400], held[39_920]]]
    file.write(np.full((50, 50), 7, "u2"), **GRAY)
    answer = ask(file, [light(0, RED, None)])
    assert answer.json["ranges"] == [[7, 8]]
    assert shown(answer).max() == 0


def test_numbers_that_are_not_finite(file: File) -> None:
    values = np.full((40, 40), 500, "f4")
    values[:10], values[10:20], values[20:30] = np.nan, np.inf, -np.inf
    file.write(values, **GRAY)
    drawn = shown(ask(file, [light(0)]))[..., 0]
    assert [drawn[row * drawn.shape[0] // 40, 5] for row in (5, 15, 25, 35)] == [0, 255, 0, 128]


def test_a_picture_in_white_light(file: File) -> None:
    file.write(fields(), photometric="rgb")
    assert_fields(shown(ask(file)))
    # With 16 bits, the three colors share one range, thus the balance stays.
    file.write(fields().astype("u2") * 100, photometric="rgb")
    answer = ask(file, [light(at, color, None) for at, color in enumerate((RED, GREEN, BLUE))])
    assert answer.json["ranges"] == [[0, 21_000]] * 3
    assert np.abs(shown(answer)[100, 10] - np.array([200, 10, 20]) * 255 / 210).max() <= 1


def test_the_label_of_a_slide_has_no_picture(file: File) -> None:
    with tifffile.TiffWriter(file.path, ome=True) as out:
        for name, data in (("scan", fields(1_200, 1_500)), ("label image", fields(200, 190)), ("macro image", fields(300, 900))):
            size = {"PhysicalSizeX": 0.5, "PhysicalSizeY": 0.5} if name == "scan" else {}
            out.write(data, photometric="rgb", metadata={"axes": "YXS", "Name": name, **size})
    assert_fields(shown(ask(file, image="scan")))
    for name in ("label image", "macro image"):
        assert ask(file, image=name).refusal == NOT_FOUND


@pytest.mark.parametrize("name", [None, "tissue"])
def test_a_picture_in_colors_beside_a_scan_reaches_no_agent(file: File, name: str | None) -> None:
    """It has no telling name and no size of a pixel, thus it can be the label. An agent reads a picture and a measure."""
    with tifffile.TiffWriter(file.path, ome=True) as out:
        size = {"PhysicalSizeX": 0.5, "PhysicalSizeY": 0.5}
        out.write(fields(1_200, 1_500), photometric="rgb", metadata={"axes": "YXS", "Name": "scan", **size})
        out.write(fields(200, 190), photometric="rgb", metadata={"axes": "YXS", **({"Name": name} if name else {})})
    assert [image["name"] for image in file.images] == ["scan"]
    # A measure of the scan has the refusal of an image of colors, thus the question itself is right.
    whole = {
        "plane": 0,
        "time": 0,
        "channels": [0],
        "shape": {"kind": "box", "x": [0, 9], "y": [0, 9]},
        "exclude": False,
        "objects": None,
        "part": 0,
    }
    assert file.reader.read(file.grant, "measure", limit=1, image="scan", **whole).refusal == (422, "unsupported")
    for image in ("Image 2", "Image1", "Image:1", *([name] if name else [])):
        assert ask(file, image=image).refusal == NOT_FOUND
        assert file.reader.read(file.grant, "measure", limit=1, image=image, **whole).refusal == NOT_FOUND


def test_a_label_that_calls_itself_a_level_has_no_picture(file: File) -> None:
    """A level shows the whole image, thus the smallest one would be the picture."""
    with tifffile.TiffWriter(file.path, ome=True) as out:
        size = {"PhysicalSizeX": 0.5, "PhysicalSizeY": 0.5}
        out.write(fields(1_200, 1_500), photometric="rgb", tile=(256, 256), subifds=1, metadata={"axes": "YXS", "Name": "scan", **size})
        out.write(np.zeros((200, 190, 3), "u1"), photometric="rgb", tile=(64, 64), subfiletype=1)
    [image] = file.images
    assert image["levels"][:2] == [{"width": 1_500, "height": 1_200}, {"width": 750, "height": 600}]
    assert_fields(shown(ask(file, image="scan")))


def test_the_picture_of_noise_fits_into_an_answer(file: File) -> None:
    """The worst case of a PNG: no compression makes it smaller."""
    noise = np.random.default_rng(1).integers(0, 256, (768, 1_024, 3), "u1")
    file.write(noise, photometric="rgb")
    answer = ask(file)
    assert np.array_equal(shown(answer), noise)
    assert 2_000_000 < answer.arrays["png"].nbytes < 3_750_000


def test_the_request_of_a_picture(file: File) -> None:
    file.write(parts((0, 1, 2, 3), (0, 1, 2, 3)), **STACK)
    assert ask(file, [light(2)]).refusal == NOT_FOUND
    assert ask(file, []).refusal == NOT_FOUND
    assert ask(file, [light(0)], plane=1).refusal == NOT_FOUND
    assert ask(file, [light(0)], {"x": [300, 400], "y": [0, 10]}).refusal == BAD
    assert ask(file, [light(0)], {"x": [10, 10], "y": [0, 10]}).refusal == BAD
    for wrong in (
        [light(0), light(0)],
        [light(0, "red")],
        [light(0, "#FF0000")],
        [light(0, between=(5, 5))],
        [light(0, between=(-1e308, 1e308))],
        [{**light(0), "more": 1}],
        [light(at) for at in range(9)],
    ):
        assert ask(file, wrong).refusal == BAD
    file.write(fields(), photometric="rgb")
    assert ask(file, [light(0)]).refusal == NOT_FOUND
    assert ask(file).status == 200


@pytest.fixture
def volumes(reader: Reader, host: Host, files: Path) -> Iterator[Volumes]:
    before = set(files.iterdir())
    yield Volumes(reader, host, files)
    for made in set(files.iterdir()) - before:
        made.unlink()


SIZE = (24, 32, 16)
# The axes of the patient that go across a plane and up, and the way of the screen along each one.
PLANES = {"axial": (2, (0, -1), (1, -1)), "coronal": (1, (0, -1), (2, -1)), "sagittal": (0, (1, 1), (2, -1))}


def cut(volumes: Volumes, *names: str, plane: str = "axial", at: Any = None, window: Any = (0, 1_000)) -> Answer:
    return volumes.reader.read(volumes.host.grant(*names), "slice", limit=1, plane=plane, at=at, window=window)


def seen(volume: Any, plane: str, at: int) -> Array:
    """The slice in the axes of the patient, as the viewer of the app draws it."""
    through, (_, way_across), (_, way_down) = PLANES[plane]
    turned = nib.as_closest_canonical(volume)
    one = np.asanyarray(turned.dataobj).take(at, axis=through).T
    turned_to_screen: Array = one[::way_down, ::way_across]
    return turned_to_screen


@pytest.mark.parametrize("plane", list(PLANES))
@pytest.mark.parametrize("order", ["LAS", "RAS", "PSR", "SRA", "LPI"])
def test_a_slice_shows_the_sides_of_the_patient(volumes: Volumes, plane: str, order: str) -> None:
    values = np.random.default_rng(4).integers(0, 1_000, SIZE, "i2")
    image = nib.Nifti1Image(values, AFFINE)
    change = nib.orientations.ornt_transform(nib.io_orientation(AFFINE), nib.orientations.axcodes2ornt(order))
    turned = image.as_reoriented(change)
    nib.save(turned, volumes.folder / "volume.nii.gz")
    count = nib.as_closest_canonical(turned).shape[PLANES[plane][0]]
    answer = cut(volumes, "volume.nii.gz", plane=plane, at=3)
    assert (answer.json["slice"], answer.json["slices"]) == (3, count)
    drawn, wanted = shown(answer), seen(turned, plane, 3)
    # The picture has the proportions of the body, thus each voxel is a rectangle. The pixel at its middle can be
    # one pixel off, which is at most a thirteenth of the way to the next voxel.
    steps = [abs(AFFINE[axis, axis]) for axis, _ in PLANES[plane][1:]]
    assert drawn.shape[1] / drawn.shape[0] == pytest.approx(wanted.shape[1] * steps[0] / (wanted.shape[0] * steps[1]), rel=0.01)
    rows, columns = (((np.arange(side) + 0.5) * size / side).astype(int) for side, size in zip(wanted.shape, drawn.shape, strict=True))
    np.testing.assert_allclose(drawn[np.ix_(rows, columns)], wanted / 1_000 * 255, atol=20)
    # The place of the slice names the same one.
    again = cut(volumes, "volume.nii.gz", plane=plane, at=answer.json["place"])
    assert (again.json["slice"], again.json["place"]) == (3, answer.json["place"])
    assert np.array_equal(shown(again), drawn)


def test_the_middle_slice_and_a_wrong_one(volumes: Volumes) -> None:
    name = volumes.nifti("volume.nii", np.zeros(SIZE, "i2"))
    assert cut(volumes, name).json["slice"] == 8
    assert cut(volumes, name, at=15).json["slice"] == 15
    assert cut(volumes, name, at=16).refusal == BAD
    assert cut(volumes, name, at=[900, 0, 10]).refusal == BAD
    assert cut(volumes, name, plane="oblique").refusal == BAD
    assert cut(volumes, name, window=[5, 5]).refusal == BAD


@pytest.mark.parametrize("size", [(1, 30_000, 30_000), (30_000, 30_000, 1)])
def test_a_slice_that_does_not_fit_into_the_memory(volumes: Volumes, size: tuple[int, int, int]) -> None:
    """The file is a header with zeros in gzip, thus it is small."""
    head = bytearray(nib.Nifti1Image(np.zeros((1, 1, 1), "u1"), AFFINE).to_bytes()[:352])
    head[40:48] = np.array([3, *size], "<u2").tobytes()
    (volumes.folder / "large.nii.gz").write_bytes(gzip.compress(bytes(head), 1))
    before = volumes.reader.next_line()
    plane = "sagittal" if size[0] == 1 else "axial"
    assert cut(volumes, "large.nii.gz", plane=plane).refusal == (422, "too-large")
    assert volumes.reader.line(before)["memory_bytes"] < 1 << 30


@pytest.mark.parametrize(("size", "plane"), [((1_300, 1_300, 40), "sagittal"), ((3_000, 3_000, 2), "axial")])
def test_a_slice_and_the_volume_around_it_share_the_memory(volumes: Volumes, size: tuple[int, int, int], plane: str) -> None:
    """Each of the two parts fits alone, and both together do not."""
    head = bytearray(nib.Nifti1Image(np.zeros((1, 1, 1), "f8"), AFFINE).to_bytes()[:352])
    head[40:48] = np.array([3, *size], "<u2").tobytes()
    (volumes.folder / "large.nii.gz").write_bytes(gzip.compress(bytes(head), 1))
    assert cut(volumes, "large.nii.gz", plane=plane).refusal == (422, "too-large")


def test_the_window_of_a_volume(volumes: Volumes) -> None:
    """The one of the question, else the one of the file, else soft tissue for a CT, else the values of the slice."""
    values = np.random.default_rng(5).permutation(24 * 32 * 16).reshape(SIZE).astype("i2")
    image = nib.Nifti1Image(values, AFFINE)
    nib.save(image, volumes.folder / "volume.nii")
    held = np.sort(values[:, :, 8].ravel())
    assert cut(volumes, "volume.nii", window=None).json["window"] == [held[7], held[766]]
    for kind in (nib.Nifti1Image, nib.Nifti2Image):
        told = kind(values, AFFINE)
        told.header["cal_min"], told.header["cal_max"] = 100, 300
        (volumes.folder / "window.nii").write_bytes(told.to_bytes())
        assert cut(volumes, "window.nii", window=None).json["window"] == [100, 300]
    assert cut(volumes, "window.nii", window=(1, 2)).json["window"] == [1, 2]
    stored = np.random.default_rng(8).integers(-2_048, 2_048, (4, 30, 20))
    names = save(volumes, slices(stored))
    answer = cut(volumes, *names, window=None)
    assert (answer.json["window"], answer.json["unit"], answer.json["slices"]) == ([-160, 240], "HU", 4)
    names = save(volumes, slices(stored, WindowCenter=["50", "400"], WindowWidth=["100", "2000"]))
    assert cut(volumes, *names, window=None).json["window"] == [0, 100]
    names = save(volumes, slices(stored, WindowCenter=0, WindowWidth=200))
    assert cut(volumes, *names, window=None).json["window"] == [-100, 100]


def test_a_scan_with_text_in_its_pixels_has_no_slice(volumes: Volumes) -> None:
    """An old device draws the name of the patient into the picture, and the file says it. A slice goes to an agent."""
    values = np.random.default_rng(8).integers(-2_048, 2_048, (4, 30, 20))
    names = save(volumes, slices(values, BurnedInAnnotation="YES"))
    assert cut(volumes, *names).refusal == (422, "unsupported")
    # A person still gets the numbers of a mask.
    assert volumes.ask(*names).status == 200
    assert cut(volumes, *save(volumes, slices(values, BurnedInAnnotation="NO"))).status == 200


def test_a_slice_of_a_file_that_is_no_volume(volumes: Volumes, file: File) -> None:
    file.write(fields(), photometric="rgb")
    assert file.reader.read(file.grant, "slice", limit=1, plane="axial", at=None, window=None).refusal == NOT_FOUND
    name = volumes.nifti("volume.nii", np.zeros(SIZE, "i2"))
    whole = {"image": "Image 1", "plane": 0, "time": 0, "box": None, "channels": []}
    assert volumes.reader.read(volumes.host.grant(name), "picture", limit=1, **whole).refusal == NOT_FOUND


def test_a_picture_holds_no_text(file: File) -> None:
    """A PNG can have notes beside its pixels. Nothing of the file but its pixels goes out."""
    file.write(fields(), photometric="rgb", description="Name of a patient")
    [image] = file.images
    data = ask(file, image=image["name"]).arrays["png"].tobytes()
    at, kinds = 8, []
    while at < len(data):
        length = int.from_bytes(data[at : at + 4])
        kinds.append(data[at + 4 : at + 8])
        assert zlib.crc32(data[at + 4 : at + 8 + length]) == int.from_bytes(data[at + 8 + length : at + 12 + length])
        at += 12 + length
    assert set(kinds) == {b"IHDR", b"IDAT", b"IEND"}
