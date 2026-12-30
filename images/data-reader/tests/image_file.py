"""An image file of a test, and its reads through HTTP."""

import io
from pathlib import Path
from typing import Any

import numpy as np
import tifffile
from PIL import Image as Picture

from tests.client import Answer, Reader
from tests.host import Host

Array = np.ndarray[Any, Any]

TILE = 512
GRAY = {"photometric": "minisblack"}


def picture(height: int, width: int, kind: str = "u2", seed: int = 0) -> Array:
    """A smooth field with noise, whose values fit into 7 bits."""
    y, x = np.ogrid[0:height, 0:width]
    values: Array = np.random.default_rng(seed).integers(0, 9, (height, width))
    # A large picture has some hundred MiB of these numbers, thus no step makes a second copy.
    values += x // 9
    values += y // 7
    values %= 128
    return values.astype(kind)


COLORS = np.array([[200, 10, 20], [15, 190, 25], [20, 30, 210]], "u1")


def fields(height: int = 256, width: int = 384) -> Array:
    """A red, a green, and a blue field, side by side."""
    return np.broadcast_to(COLORS[np.arange(width) * 3 // width], (height, width, 3)).copy()


def assert_fields(picture: Array) -> None:
    """JPEG changes a color at the border of a field, and at the end of the picture. Thus this looks at the middle of each field."""
    height, width = picture.shape[:2]
    for at, color in enumerate(COLORS):
        middle = picture[height // 4 : height // 2, (6 * at + 2) * width // 18 : (6 * at + 4) * width // 18]
        assert np.abs(middle.astype(int) - color).max() <= 6


class File:
    """An image file, and its reads through HTTP."""

    def __init__(self, reader: Reader, host: Host, folder: Path) -> None:
        self.reader, self.host, self.path = reader, host, folder / "image.tif"

    def write(self, data: Array, **settings: Any) -> "File":
        tifffile.imwrite(self.path, data, **{"metadata": None, **settings})
        return self

    @property
    def grant(self) -> str:
        return self.host.grant(self.path.name)

    def facts(self) -> Answer:
        return self.reader.read(self.grant, "facts", limit=1)

    @property
    def images(self) -> list[dict[str, Any]]:
        answer = self.facts()
        assert answer.status == 200, answer.json
        assert answer.json["viewer"] == "tiles"
        found: list[dict[str, Any]] = answer.json["images"]
        return found

    def read(self, places: list[list[int]] | None = None, channels: tuple[int, ...] = (0,), **asked: Any) -> Answer:
        whole = {"image": "Image 1", "level": 0, "plane": 0, "time": 0, "channels": list(channels), "tiles": places or [[0, 0]], **asked}
        return self.reader.read(self.grant, "tiles", limit=1, **whole)

    def level(self, level: int = 0, channels: tuple[int, ...] = (0,), at: int = 0, **asked: Any) -> list[Array]:
        """Each asked channel of a whole level, or its colors, from all its tiles."""
        image = self.images[at]
        asked = {"image": image["name"], **asked}
        width, height = image["levels"][level]["width"], image["levels"][level]["height"]
        wanted = [[column, row] for row in range(-(-height // TILE)) for column in range(-(-width // TILE))]
        out: list[Array] = []
        while wanted:
            answer = self.read(wanted, channels, level=level, **asked)
            assert answer.status == 200, answer.json
            for number, size in enumerate(answer.json["tiles"]):
                column, row = wanted.pop(0)
                for each in range(len(channels) or 1):
                    values = answer.arrays[f"{number}/{each}"]
                    if channels:
                        values = values.reshape(size["height"], size["width"])
                    else:
                        values = np.asarray(Picture.open(io.BytesIO(values.tobytes())))
                        assert values.shape == (size["height"], size["width"], 3)
                    if len(out) <= each:
                        out.append(np.zeros((height, width, *values.shape[2:]), values.dtype))
                    out[each][row * TILE : row * TILE + size["height"], column * TILE : column * TILE + size["width"]] = values
        return out
