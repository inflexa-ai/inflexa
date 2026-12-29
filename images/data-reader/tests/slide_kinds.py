"""Small images in the forms of Zeiss LSM, PerkinElmer QPTIFF, Leica SCN, and Bio-Rad SCN, with known pixels."""

import io
import struct
from collections.abc import Sequence

import numpy as np
import tifffile

from tests.image_file import Array

_LSM_INFO, _LSM_MAGIC, _LSM_COLORS = 34412, 0x0400494C, 108
_XML = '<?xml version="1.0"?>\n'


def lsm(data: Array, names: Sequence[str], micrometers: float = 0.25) -> bytes:
    """`data` has the axes Z, C, Y, X. Each plane has a preview after it, as the microscope writes it."""
    planes, channels, height, width = data.shape
    record = bytearray(512)
    struct.pack_into("<8I", record, 0, _LSM_MAGIC, len(record), width, height, planes, channels, 1, 2)
    struct.pack_into("<3d", record, 40, *[micrometers * 1e-6] * 3)
    out = io.BytesIO()
    with tifffile.TiffWriter(out, byteorder="<") as file:
        for at, plane in enumerate(data):
            tags = [(_LSM_INFO, 1, len(record), bytes(record), True)] if at == 0 else []
            settings = {"planarconfig": "separate"} if channels > 1 else {}
            file.write(plane if channels > 1 else plane[0], photometric="minisblack", metadata=None, extratags=tags, **settings)
            file.write(np.full((3, 8, 8), 99, "u1"), photometric="rgb", planarconfig="separate", subfiletype=1, metadata=None)
    text = bytearray(out.getvalue())
    # The colors and the names of the channels are at a place that the record tells.
    labels = b"".join(struct.pack("<I", len(name) + 1) + name.encode() + b"\0" for name in names)
    colors = struct.pack("<6I", 24 + 4 * len(names) + len(labels), len(names), len(names), 24, 24 + 4 * len(names), 0) + bytes(
        4 * len(names)
    )
    struct.pack_into("<I", text, text.index(bytes(record)) + _LSM_COLORS, len(text))
    return bytes(text) + colors + labels


def qptiff(levels: Sequence[Array], names: Sequence[str]) -> bytes:
    """Each level has the axes C, Y, X."""
    out = io.BytesIO()
    with tifffile.TiffWriter(out, bigtiff=True) as file:
        for at, level in enumerate(levels):
            for name, page in zip(names, level, strict=True):
                kind = "ReducedResolution" if at else "FullResolution"
                fields = f"<ImageType>{kind}</ImageType><Name>{name}</Name><PixelSizeMicrons>0.5</PixelSizeMicrons>"
                about = f"{_XML}<PerkinElmer-QPI-ImageDescription>{fields}</PerkinElmer-QPI-ImageDescription>"
                file.write(page, tile=(256, 256), subfiletype=int(at > 0), description=about, software="PerkinElmer-QPI", metadata=None)
    return out.getvalue()


def leica(levels: Sequence[Array], photo: Array | None = None) -> bytes:
    """A slide of colors. The size of a view is in nanometers. `photo` shows the whole slide, thus also its label."""
    height, width = levels[0].shape[:2]
    pages = "".join(f'<dimension sizeX="{one.shape[1]}" sizeY="{one.shape[0]}" r="{at}" ifd="{at}"/>' for at, one in enumerate(levels))
    view = f'<view sizeX="{width * 500}" sizeY="{height * 500}" offsetX="0" offsetY="0"/>'
    image = f'<image name="slide"><pixels sizeX="{width}" sizeY="{height}">{pages}</pixels>{view}</image>'
    if photo is not None:
        high, wide = photo.shape[:2]
        page = f'<dimension sizeX="{wide}" sizeY="{high}" r="0" ifd="{len(levels)}"/>'
        whole = '<view sizeX="9000000" sizeY="9000000" offsetX="0" offsetY="0"/>'
        image += f'<image name="first"><pixels sizeX="{wide}" sizeY="{high}">{page}</pixels>{whole}</image>'
        levels = [*levels, photo]
    slide = f'<collection name="a" sizeX="9000000" sizeY="9000000">{image}</collection>'
    about = f'{_XML}<scn xmlns="http://www.leica-microsystems.com/scn/2010/10/01">{slide}</scn>'
    out = io.BytesIO()
    with tifffile.TiffWriter(out, bigtiff=True) as file:
        for at, level in enumerate(levels):
            file.write(level, tile=(256, 256), photometric="rgb", description=about if at == 0 else None, metadata=None)
    return out.getvalue()


def gel(data: Array, declared: tuple[int, int] | None = None) -> bytes:
    """`declared` is the width and the height that the text gives, when it lies."""
    width, height = declared or data.shape[::-1]

    def part(kind: str, name: str, body: bytes) -> bytes:
        return f"Content-Type: {kind}\r\nContent-Length: {len(body)}\r\nContent-Description: {name}\r\n\r\n".encode() + body

    header = (
        f'<root><name></name><image_id>0</image_id><endian>little</endian><size_pix width="{width}" height="{height}"/>'
        f'<size_mm width="{width / 10}" height="{height / 10}" known="true"/><scanner max_value="65535" data_ceiling="65535"/></root>'
    )
    inside = b"".join(
        b"--inside\r\n" + one
        for one in (
            part("application/octet-stream", "ImageData", data.astype("<u2").tobytes()),
            part("text/xml", "ImageHeader", header.encode()),
        )
    )
    item = part("text/xml", "ItemHeaderTag", b'<root version="2"><name>a gel</name><channel_count>1</channel_count></root>')
    scan = b'Content-Type: multipart/mixed; boundary="inside"\r\nContent-Description: ScanImageTag0\r\n\r\n' + inside + b"--inside--\r\n"
    head = b'MIME-Version: 1.0 (Generated by Image Lab 6.0.0)\r\nContent-Type: multipart/mixed; boundary="outside"\r\n\r\n'
    return head + b"--outside\r\n" + item + b"--outside\r\n" + scan + b"--outside--\r\n"
