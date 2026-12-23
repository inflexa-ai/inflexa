"""The binary answer: the length of the header, the header, and each array at a multiple of 8 bytes."""

import json
import struct
from typing import Any

import numpy as np

from data_reader.hdf5 import Array

_TYPES = ("i1", "i2", "i4", "f4", "f8")


def number(values: Array) -> Array:
    """The values in the type that they have, or as f8 when the contract does not have this type."""
    name = f"{values.dtype.kind}{values.dtype.itemsize}"
    return values.astype(f"<{name if name in _TYPES else 'f8'}", copy=False)


def binary(header: dict[str, Any], arrays: dict[str, Array]) -> bytes:
    described = [{"name": name, "type": f"{a.dtype.kind}{a.dtype.itemsize}", "length": len(a)} for name, a in arrays.items()]
    text = json.dumps({**header, "arrays": described}).encode()
    out = bytearray(struct.pack("<I", len(text)) + text)
    for array in arrays.values():
        out += bytes(-len(out) % 8)
        out += np.ascontiguousarray(array).tobytes()
    return bytes(out)
