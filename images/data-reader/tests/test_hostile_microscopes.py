"""Broken and hostile files of microscope vendors. Each gives an answer of the contract, and no file stops the reads of another one."""

import struct
import zlib
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor
from typing import Any

import imagecodecs
import numpy as np
import pytest

from tests.image_file import File, picture
from tests.microscope_file import GRAY16, POSITIONS, TIMES, ZSTD, Block, Series, czi, lif, nd2

DATA = picture(24, 32)
C = {"C": (0, 1)}
GOOD = {
    "czi": czi([Block(DATA.tobytes(), GRAY16, 0, 0, 32, 24, C)]),
    "nd2": nd2(DATA[None, ..., None]),
    "packed nd2": nd2(DATA[None, ..., None], True),
    "lif": lif([Series("A", DATA[None, None, None])]),
}
REFUSALS = {(422, "unsupported"), (422, "too-large")}
RIGHT = (200, True)


def outcomes(file: File, data: bytes) -> set[tuple[int, Any]]:
    """The refusal of the facts, or of a tile of each image. For a tile that opens, whether it has the pixels of the good file."""
    file.path.write_bytes(data)
    facts = file.facts()
    if facts.status != 200:
        return {facts.refusal}
    answers = [file.read(image=image["name"]) for image in facts.json["images"][:3]]
    return {(200, one.arrays["0/0"].tobytes() == DATA.tobytes()) if one.status == 200 else one.refusal for one in answers}


@pytest.mark.parametrize("vendor", GOOD)
def test_the_file_with_no_change_opens(file: File, vendor: str) -> None:
    file.path.write_bytes(GOOD[vendor])
    np.testing.assert_array_equal(file.level()[0], DATA)


@pytest.mark.parametrize("part", range(1, 20))
@pytest.mark.parametrize("vendor", GOOD)
def test_a_file_that_is_cut(file: File, vendor: str, part: int) -> None:
    """The text of a CZI is at its end, and the picture does not need it."""
    whole = GOOD[vendor]
    assert outcomes(file, whole[: len(whole) * part // 20]) <= ({*REFUSALS, RIGHT} if vendor == "czi" else REFUSALS)


@pytest.mark.parametrize("vendor", GOOD)
def test_bytes_that_are_wrong(file: File, vendor: str) -> None:
    """Bytes in the pixels change only the pixels. Each other one gives a refusal, or a picture that the file now describes."""
    whole = np.frombuffer(GOOD[vendor], "u1")
    for seed in range(40):
        random = np.random.default_rng(seed)
        changed = whole.copy()
        places = random.integers(0, len(whole), 12)
        changed[places] = random.choice([0, 1, 0x7F, 0x80, 0xFF], 12)
        assert outcomes(file, changed.tobytes()) <= {*REFUSALS, RIGHT, (200, False), (404, "not_found")}, seed


HUGE = 1 << 30
PIXELS = DATA.tobytes()
LIES = {
    "a block that is too large": czi([Block(PIXELS, GRAY16, 0, 0, HUGE, HUGE, C)]),
    "a block with more pixels than bytes": czi([Block(PIXELS, GRAY16, 0, 0, 32, 48, C)]),
    "a block with no pixels": czi([Block(b"", GRAY16, 0, 0, 0, 0, C)]),
    "a type of pixels": czi([Block(PIXELS, 99, 0, 0, 32, 24, C)]),
    "a compression": czi([Block(PIXELS, GRAY16, 0, 0, 32, 24, C, 99)]),
    "a width": nd2(DATA[None, ..., None], uiWidth=1 << 31),
    "no width": nd2(DATA[None, ..., None], uiWidth=0),
    "a height": nd2(DATA[None, ..., None], uiHeight=1 << 31),
    "a row": nd2(DATA[None, ..., None], uiWidthBytes=1 << 31),
    "a very large frame": nd2(DATA[None, ..., None], uiWidthBytes=64, uiHeight=1 << 24),
    "a count of components": nd2(DATA[None, ..., None], uiComp=60_000),
    "a count of positions": nd2(np.stack([DATA, DATA])[..., None], loops=((TIMES, 2), (POSITIONS, 1 << 31))),
    "a count of bits": nd2(DATA[None, ..., None], uiBpcInMemory=7),
    "no size of a block": lif([Series("A", DATA[None, None, None])], sizes=[0]),
}


@pytest.mark.parametrize("lie", LIES)
def test_a_number_that_is_wrong(file: File, lie: str) -> None:
    assert outcomes(file, LIES[lie]) <= REFUSALS


def test_a_size_that_does_not_matter(file: File) -> None:
    assert outcomes(file, lif([Series("A", DATA[None, None, None])], sizes=[1 << 62])) == {RIGHT}


@pytest.mark.parametrize("change", ["no mark", "too many dimensions", "a count that is too large", "a count that is too small"])
def test_a_directory_that_breaks_after_the_first_block(file: File, change: str) -> None:
    """The second block must not become a black place."""
    blocks = [Block(PIXELS, GRAY16, 32 * at, 0, 32, 24, C) for at in range(2)]
    whole = bytearray(czi(blocks, count={"a count that is too large": 3, "a count that is too small": 1}.get(change)))
    second = whole.rindex(b"DV")
    if change == "no mark":
        whole[second] = 0
    elif change == "too many dimensions":
        whole[second + 28 : second + 32] = (33).to_bytes(4, "little")
    file.path.write_bytes(whole)
    assert file.facts().refusal == (422, "unsupported")


def test_blocks_that_are_very_far_apart(file: File) -> None:
    blocks = [Block(PIXELS, GRAY16, at, at, 32, 24, C) for at in (0, 1 << 30)]
    file.path.write_bytes(czi(blocks))
    assert file.facts().refusal == (422, "too-large")


@pytest.mark.parametrize("vendor", ["czi", "nd2"])
def test_pixels_that_unpack_without_end(file: File, vendor: str) -> None:
    """The picture says that it has 768 pixels, and it unpacks to 1 GiB."""
    if vendor == "czi":
        made = czi([Block(bytes(imagecodecs.zstd_encode(bytes(HUGE))), GRAY16, 0, 0, 32, 24, C, ZSTD)])
    else:
        good = GOOD["packed nd2"]
        packed = zlib.compress(PIXELS, 1)
        packer = zlib.compressobj(9)
        endless = b"".join(bytes(packer.compress(bytes(1 << 24))) for _ in range(64)) + packer.flush()
        # The size of a chunk is before its name, and the name of a frame has 4,072 bytes.
        start = good.index(packed)
        head = start - 8 - 4072 - 8
        made = good[:head] + (8 + len(endless)).to_bytes(8, "little") + good[head + 8 : start] + endless + good[start + len(packed) :]
        # The place of the map moved.
        moved = int.from_bytes(good[-8:], "little") + len(endless) - len(packed)
        made = made[:-8] + moved.to_bytes(8, "little")
    file.path.write_bytes(made)
    before = file.reader.next_line()
    answer = file.read()
    assert answer.refusal == (422, "unsupported") or answer.arrays["0/0"].tobytes() in (bytes(len(PIXELS)), PIXELS)
    line = file.reader.line(before)
    assert line["reason"] in (None, "decode")
    assert line["memory_bytes"] < 500 << 20


def with_text(whole: bytes, change: Callable[[str], str]) -> bytes:
    """A LIF file with another text. The text starts at byte 13, after its size and its length."""
    [length] = struct.unpack_from("<i", whole, 9)
    text = change(whole[13 : 13 + 2 * length].decode("utf-16-le")).encode("utf-16-le")
    return struct.pack("<iiBi", 0x70, 5 + len(text), 0x2A, len(text) // 2) + text + whole[13 + 2 * length :]


def test_a_text_that_grows_without_end(file: File) -> None:
    """Each entity of the text holds the one before ten times."""
    entities = "".join(f'<!ENTITY e{at} "{f"&e{at - 1};" * 10}">' for at in range(1, 12))
    head = f'<!DOCTYPE x [<!ENTITY e0 "aaaaaaaaaa">{entities}]>'
    before = file.reader.next_line()
    assert outcomes(file, with_text(lif([Series("&e11;", DATA[None, None, None])]), lambda text: head + text)) <= {*REFUSALS, RIGHT}
    assert file.reader.line(before)["memory_bytes"] < 500 << 20


@pytest.mark.parametrize(("count", "step", "opens"), [(100, 2 << 20, False), (43, 3 << 20, True)])
def test_a_lif_with_very_large_steps_in_a_row(file: File, count: int, step: int, opens: bool) -> None:
    """The library reads a row from its first pixel to its last one, with all that is between them. The step after the last one is not."""
    side = 200 << 20
    whole = lif([Series("A", np.zeros((1, 1, 1, 1, side), "u1"))])

    def few(text: str) -> str:
        return text.replace(f'NumberOfElements="{side}"', f'NumberOfElements="{count}"').replace('BytesInc="1"', f'BytesInc="{step}"')

    file.path.write_bytes(with_text(whole, few))
    assert file.facts().status == (200 if opens else 422)


NAMED = b"ImageAttributesLV!"


@pytest.mark.parametrize("change", ["another name", "another chunk"])
def test_an_nd2_with_attributes_that_only_look_right(file: File, change: str) -> None:
    """The library does not find the attributes, and it would go through the whole file for them."""
    frames = np.random.default_rng(0).integers(0, 4096, (40, 500, 500, 1), "u2")
    whole = nd2(frames)
    if change == "another name":
        at, start = whole.rindex(NAMED), int.from_bytes(whole[-8:], "little")
        size = int.from_bytes(whole[start + 8 : start + 16], "little")
        whole = whole[: start + 8] + struct.pack("<Q", size + 1) + whole[start + 16 : at] + b"x" + whole[at:]
    else:
        whole = whole.replace(b"ND2 FILEMAP SIGNATURE NAME 0001!", b"ND2 FILEMAP SIGNATURE NAME 0002!")
    file.path.write_bytes(whole)
    before = file.reader.next_line()
    assert file.facts().refusal == (422, "unsupported")
    assert file.reader.line(before)["storage_bytes"] < 2_000_000


def test_an_nd2_that_names_a_size_two_times(file: File) -> None:
    whole = GOOD["nd2"]
    named = b"\x03" + bytes([len("uiHeight") + 1]) + "uiHeight\0".encode("utf-16-le")
    other = b"\x03" + bytes([len("uiQuality") + 1]) + "uiQuality\0".encode("utf-16-le")
    assert whole.count(named) == whole.count(other) == 1
    # The two names do not have the same length, thus the name before takes one more letter.
    twice = whole.replace(other, b"\x03" + bytes([len("uiHeight") + 1]) + "uiHeight\0".encode("utf-16-le") + b"\0\0")
    file.path.write_bytes(twice)
    assert file.facts().refusal == (422, "unsupported")


def test_an_nd2_with_no_map(file: File) -> None:
    """The library would go through the whole file for the frames."""
    frames = np.random.default_rng(0).integers(0, 4096, (40, 500, 500, 1), "u2")
    file.path.write_bytes(nd2(frames)[:-8] + bytes(8))
    before = file.reader.next_line()
    assert file.facts().refusal == (422, "unsupported")
    assert file.reader.line(before)["storage_bytes"] < 2_000_000


def test_a_good_file_beside_the_hostile_ones(file: File) -> None:
    good = file.path.with_name("good.czi")
    good.write_bytes(GOOD["czi"])
    file.path.write_bytes(LIES["a block that is too large"])
    asked = {"image": "Image 1", "level": 0, "plane": 0, "time": 0, "channels": [0], "tiles": [[0, 0]]}
    with ThreadPoolExecutor(4) as pool:
        broken = [pool.submit(file.read) for _ in range(3)]
        assert file.reader.read(file.host.grant(good.name), "tiles", limit=1, **asked).status == 200
        assert all(one.result().refusal in REFUSALS for one in broken)
    good.unlink()
