"""Files of microscope vendors with known pixels."""

import struct
import zlib
from collections.abc import Iterable, Sequence
from typing import Any, NamedTuple

import numpy as np

Array = np.ndarray[Any, Any]

GRAY8, GRAY16, FLOAT, BGR24, BGR48 = 0, 1, 2, 3, 4
UNCOMPRESSED, ZSTD = 0, 5


class Block(NamedTuple):
    """One stored rectangle of a CZI file. `dims` has the start and the size of each other dimension. A block
    with a `part` is in another file."""

    data: bytes
    kind: int
    x: int
    y: int
    width: int
    height: int
    dims: dict[str, tuple[int, int]]
    compression: int = UNCOMPRESSED
    scale: int = 1
    part: int = 0


def czi(blocks: Iterable[Block], metadata: str = "", count: int | None = None) -> bytes:
    """A CZI file. `count` is the count of the blocks that the directory names, when it lies."""

    def segment(name: bytes, body: bytes) -> bytes:
        size = -(-len(body) // 32) * 32
        return struct.pack("<16sqq", name, size, len(body)) + body.ljust(size, b"\0")

    out, entries = bytearray(segment(b"ZISRAWFILE", bytes(512))), []
    for block in blocks:
        sizes = {
            "X": (block.x, block.width * block.scale, block.width),
            "Y": (block.y, block.height * block.scale, block.height),
            **{name: (start, size, size) for name, (start, size) in block.dims.items()},
        }
        pyramid = 0 if block.scale == 1 else 2
        place = 0 if block.part else len(out)
        entry = struct.pack("<2siqiiB5xi", b"DV", block.kind, place, block.part, block.compression, pyramid, len(sizes))
        for name, (start, size, stored) in sizes.items():
            entry += struct.pack("<4siifi", name.encode(), start, size, float(start), stored)
        entries.append(entry)
        if block.part:
            continue
        head = (struct.pack("<iiq", 0, 0, len(block.data)) + entry).ljust(256, b"\0")
        out += segment(b"ZISRAWSUBBLOCK", head + block.data)
    places = [len(out)]
    out += segment(b"ZISRAWDIRECTORY", struct.pack("<i", len(entries) if count is None else count) + bytes(124) + b"".join(entries))
    places.append(len(out))
    text = f"<ImageDocument><Metadata>{metadata}</Metadata></ImageDocument>".encode()
    out += segment(b"ZISRAWMETADATA", struct.pack("<ii", len(text), 0) + bytes(248) + text)
    struct.pack_into("<iiii16s16siqqiq", out, 32, 1, 0, 0, 0, b"a" * 16, b"a" * 16, 0, *places, 0, 0)
    return bytes(out)


class Series(NamedTuple):
    """An image of a LIF file, with the axes C, T, Z, Y, X and perhaps the samples of colors at the end. `bits` are the ones that each
    channel names, when they lie."""

    name: str
    data: Array
    channels: Sequence[str] = ()
    micrometers: float = 0.5
    # The block holds the raw times of single photons, and not a picture.
    is_photons: bool = False
    bits: Sequence[int] = ()


def lif(images: Sequence[Series], sizes: Sequence[int] | None = None) -> bytes:
    """A LIF file. `sizes` are the sizes of the blocks that the text names, when it lies."""

    def block(body: bytes) -> bytes:
        return struct.pack("<ii", 0x70, len(body)) + body

    elements, blocks = [], []
    for at, image in enumerate(images):
        data = image.data
        counts, step, dimensions = data.shape, data.dtype.itemsize, []
        colors = counts[5] if data.ndim == 6 else 1
        inside = step * colors
        plane = counts[3] * counts[4] * inside
        steps = {1: (counts[4], inside), 2: (counts[3], counts[4] * inside), 3: (counts[2], plane), 4: (counts[1], plane * counts[2])}
        for number, (count, distance) in steps.items():
            if count > 1 or number <= 2:
                unit, length = ("s", count - 1) if number == 4 else ("m", (count - 1) * image.micrometers * 1e-6)
                dimensions.append(
                    f'<DimensionDescription DimID="{number}" NumberOfElements="{count}" Origin="0" Length="{length}" Unit="{unit}"'
                    f' BytesInc="{distance}" BitInc="0"/>'
                )
        names = ("Red", "Green", "Blue") if colors == 3 else image.channels or ["Gray"] * counts[0]
        apart = step if colors == 3 else plane * counts[1] * counts[2]
        bits = image.bits or [8 * step] * len(names)
        channels = [
            f'<ChannelDescription DataType="0" ChannelTag="{number + 1 if colors == 3 else 0}" Resolution="{bits[number]}"'
            f' NameOfMeasuredQuantity="" Min="0" Max="255" Unit="" LUTName="{name}" IsLUTInverted="0"'
            f' BytesInc="{number * apart}" BitInc="0"/>'
            for number, name in enumerate(names)
        ]
        size = data.nbytes if sizes is None else sizes[at]
        inside_image = f"<Channels>{''.join(channels)}</Channels><Dimensions>{''.join(dimensions)}</Dimensions>"
        described = f"<Image><ImageDescription>{inside_image}</ImageDescription></Image>"
        if image.is_photons:
            axes = zip("XY", (counts[4], counts[3]), strict=True)
            sides = "".join(
                f"<Dimension><DimensionIdentifier>{axis}</DimensionIdentifier><Size>{side}</Size></Dimension>" for axis, side in axes
            )
            raw = f"<RawData><Format>LMSCOMPRESSED</Format><Dimensions>{sides}</Dimensions></RawData>"
            described = f'<SingleMoleculeDetection IsImage="true"><Dataset>{raw}</Dataset></SingleMoleculeDetection>'
        elements.append(
            f'<Element Name="{image.name}" Visibility="1" UniqueID="{at}"><Memory Size="{size}" MemoryBlockID="MemBlock_{at}"/>'
            f"<Data>{described}</Data></Element>"
        )
        named = f"MemBlock_{at}"
        blocks.append(block(struct.pack("<BqBi", 0x2A, size, 0x2A, len(named)) + named.encode("utf-16-le")) + data.tobytes())
    text = (
        '<LMSDataContainerHeader Version="2"><Element Name="all" Visibility="1" UniqueID="all"><Data><Experiment/></Data>'
        f'<Memory Size="0" MemoryBlockID="MemBlock_all"/><Children>{"".join(elements)}</Children></Element></LMSDataContainerHeader>'
    )
    return block(struct.pack("<Bi", 0x2A, len(text)) + text.encode("utf-16-le")) + b"".join(blocks)


def _value(name: str, value: Any) -> bytes:
    """A named value of the text of an ND2 file. A dictionary is a level, whose size counts from its own start."""
    named = f"{name}\0"
    kind = {int: 3, float: 6, str: 8, dict: 11}[type(value)]
    head = struct.pack("<BB", kind, len(named)) + named.encode("utf-16-le")
    match value:
        case int():
            return head + struct.pack("<I", value)
        case float():
            return head + struct.pack("<d", value)
        case str():
            return head + f"{value}\0".encode("utf-16-le")
        case _:
            inside = b"".join(_value(*item) for item in value.items())
            return head + struct.pack("<IQ", len(value), len(head) + 12 + len(inside)) + inside + bytes(8 * len(value))


TIMES, POSITIONS, PLANES = 1, 2, 4


def nd2(
    frames: Array,
    compressed: bool = False,
    loops: Sequence[tuple[int, int]] = (),
    channels: Sequence[tuple[str, int]] = (),
    micrometers: float = 0.5,
    is_old: bool = False,
    **changes: int,
) -> bytes:
    """An ND2 file with frames of the axes of all loops as one, Y, X, and components. `loops` has the kind and the count of each loop, the
    outer one first. `channels` has the name of each channel and its count of components. Three of 8 bits are stored blue first. An old
    file has its attributes in XML."""

    def chunk(name: bytes, body: bytes) -> bytes:
        return struct.pack("<IIQ", 0x0ABECEDA, len(name), len(body)) + name + body

    count, height, width, components = frames.shape
    bits = 8 * frames.itemsize
    attributes = {
        "uiWidth": width,
        "uiWidthBytes": width * components * frames.itemsize,
        "uiHeight": height,
        "uiComp": components,
        "uiBpcInMemory": bits,
        "uiBpcSignificant": bits,
        "uiSequenceCount": count,
        "uiTileWidth": width,
        "uiTileHeight": height,
        "eCompression": 0 if compressed else 2,
        "uiQuality": 1,
        **changes,
    }
    experiment: dict[str, Any] = {}
    for kind, times in reversed(loops):
        about: dict[str, Any] = {"uiCount": times}
        if kind == POSITIONS and times < 1000:
            about["Points"] = {f"i{at:010}": {"dPosX": float(at), "dPosY": 0.0, "dPosName": f"Place {at + 1}"} for at in range(times)}
        inner = {"ppNextLevelEx": {"i0000000000": experiment}} if experiment else {}
        experiment = {"eType": kind, "uLoopPars": about, **inner}
    named = channels or [(f"Channel {at + 1}", 1) for at in range(components)]
    planes = {f"a{at}": {"uiCompCount": parts, "uiSampleIndex": at, "sDescription": name} for at, (name, parts) in enumerate(named)}
    picture = {"dCalibration": micrometers, "bCalibrated": 1, "sPicturePlanes": {"uiCount": len(planes), "sPlaneNew": planes}}
    described = (b"ImageAttributesLV!", _value("SLxImageAttributes", attributes))
    if is_old:
        inside = "".join(f'<{name} runtype="lx_uint32" value="{number}"/>' for name, number in attributes.items())
        text = (
            f'<?xml version="1.0" encoding="UTF-8"?><variant version="1.0"><no_name runtype="CLxListVariant">{inside}</no_name></variant>'
        )
        described = (b"ImageAttributes!", text.encode())
    chunks = [
        (b"ND2 FILE SIGNATURE CHUNK NAME01!", b"Ver3.0".ljust(64, b"\0")),
        described,
        (b"ImageMetadataSeqLV|0!", _value("SLxPictureMetadata", picture)),
    ]
    if experiment:
        chunks.append((b"ImageMetadataLV!", _value("SLxExperiment", experiment)))
    for at, frame in enumerate(frames):
        pixels = zlib.compress(frame.tobytes(), 1) if compressed else frame.tobytes()
        chunks.append((f"ImageDataSeq|{at}!".encode(), struct.pack("<d", float(at)) + pixels))
    out, places = bytearray(), bytearray()
    for name, body in chunks:
        places += name + struct.pack("<QQ", len(out), len(body))
        # The pixels of a frame start 4,096 bytes after the start of the chunk, and their time is before them.
        out += chunk(name.ljust(4072, b"\0") if name.startswith(b"ImageDataSeq") else name, body)
    map_at = len(out)
    places += b"ND2 CHUNK MAP SIGNATURE 0000001!" + struct.pack("<QQ", map_at, 0)
    out += chunk(b"ND2 FILEMAP SIGNATURE NAME 0001!", bytes(places))
    return bytes(out) + b"ND2 CHUNK MAP SIGNATURE 0000001!" + struct.pack("<Q", map_at)
