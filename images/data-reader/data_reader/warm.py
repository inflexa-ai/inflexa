"""Load what a decoder needs, before the first fork.

A library loads parts of itself at their first use, and a locked process cannot open them. Thus this module does each kind of read of
each layout one time, on a small file in memory. A read that fails here stops the start of the service.
"""

import io
from collections.abc import Sequence

import h5py
import numpy as np

from data_reader import cells_hdf5, decoder  # noqa: F401
from data_reader.cells import Cells
from data_reader.hdf5 import Hdf5
from data_reader.remote import Range, Remote
from data_reader.report import Report
from data_reader.request import Kind, Read, Region

_READS: tuple[tuple[Kind, str], ...] = (
    ("facts", ""),
    ("map", "X_umap"),
    ("column", "group"),
    ("column", "text"),
    ("column", "flag"),
    ("column", "masked"),
    ("feature", "b"),
    ("features", "b"),
)


class Held(Remote):
    def __init__(self, data: bytes) -> None:
        super().__init__(-1, len(data))
        self._data = data

    def _fetch(self, ranges: Sequence[Range]) -> list[bytes]:
        return [self._data[start:end] for start, end in ranges]


def _file(layout: str) -> bytes:
    out = io.BytesIO()
    with h5py.File(out, "w") as file:
        for name, index in (("obs", ["x", "y"]), ("var", ["a", "b"])):
            file.create_group(name).attrs["_index"] = "_index"
            file[name]["_index"] = index
        file["obs/group/codes"], file["obs/group/categories"] = np.array([0, -1], "i1"), ["é"]
        file["obs/text"], file["obs/flag"] = np.array(["é".encode(), b""]), [True, False]
        file["obs/masked/values"], file["obs/masked/mask"] = [1, 2], [True, False]
        file.create_dataset("obsm/X_umap", data=np.eye(2), chunks=(1, 2), compression="lzf")
        if layout == "dense":
            file.create_dataset("X", data=np.eye(2), chunks=(1, 2), compression="gzip", shuffle=True, fletcher32=True)
        else:
            file.create_group("X").attrs.update({"encoding-type": layout, "shape": [2, 2]})
            for name, values in (("indptr", [0, 1, 2]), ("indices", [0, 1]), ("data", [1.0, 1.0])):
                file["X"].create_dataset(name, data=values, chunks=(1,), compression="gzip")
    return out.getvalue()


for _layout in ("dense", "csr_matrix", "csc_matrix"):
    for _kind, _name in _READS:
        for _region in (None, Region("X_umap", (0, 1), (0, 0))):
            Cells(cells_hdf5.opened(Hdf5(Held(_file(_layout)))), Report()).answer(Read(_kind, 1, _region, _name))
