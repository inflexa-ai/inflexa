"""Load what a decoder needs, before the first fork.

A library loads parts of itself at their first use, and a locked process cannot open them. Thus this module does each kind of read of
each layout one time, on a small file in memory. A read that fails here stops the start of the service.
"""

import bz2
import codecs
import ctypes
import gzip
import io
import lzma
import struct
import zlib
from collections.abc import Sequence
from zipfile import ZipFile

import duckdb
import h5py
import numpy as np
from fsspec.implementations.memory import MemoryFileSystem
from pydicom import charset
from pydicom.dataset import Dataset, FileMetaDataset
from pydicom.uid import UID, ExplicitVRLittleEndian, RLELossless

from data_reader import (
    decoder,  # noqa: F401
    picture,
)
from data_reader.image_objects import objects
from data_reader.r import CHAR, HAS_ATTRIBUTES, HAS_TAG, INTEGER, LATIN_1, LIST, NOTHING, PAIRS, REAL, SYMBOL, TEXT
from data_reader.remote import Range, Remote
from data_reader.report import Report
from data_reader.request import Coverage, Filter, InSet, InVolume, Kind, OfColumn, Place, Read, Region, TextIs, Variants
from data_reader.scan import CONFIG
from data_reader.table import MISSING_IN_R
from data_reader.tiles import jpeg
from data_reader.viewers import answer_of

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


def _records() -> bytes:
    """The layout of a file from before AnnData 0.7."""
    out = io.BytesIO()
    text = h5py.string_dtype()
    kinds = [("index", "S1"), ("group", "i1"), ("text", text), ("flag", "?"), ("masked", "f8")]
    with h5py.File(out, "w") as file:
        file.create_dataset("obs", data=np.array([("x", 0, "é", True, 1), ("y", -1, "", False, 2)], kinds), chunks=(1,), compression="gzip")
        file["var"] = np.array([("a", 1), ("b", 2)], [("index", text), ("n", "f4")])
        file["obsm"] = np.array([((0, 1),), ((1, 0),)], [("X_umap", "f4", (2,))])
        file["uns/group_categories"] = ["é"]
        file.create_group("X").attrs.update({"h5sparse_format": "csr", "h5sparse_shape": [2, 2]})
        file["X/indptr"], file["X/indices"], file["X/data"] = [0, 1, 2], [0, 1], [1.0, 1.0]
    return out.getvalue()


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


def _r_file() -> bytes:
    """A table of R with a text in Latin-1 and a date."""

    def text(value: bytes) -> bytes:
        return struct.pack(">4i", TEXT, 1, CHAR | LATIN_1, len(value)) + value

    def attributes(**values: bytes) -> bytes:
        named = (struct.pack(">4i", PAIRS | HAS_TAG, SYMBOL, CHAR, len(name)) + name.encode() + value for name, value in values.items())
        return b"".join(named) + struct.pack(">i", NOTHING)

    date = struct.pack(">2id", REAL | HAS_ATTRIBUTES, 1, 1.5) + attributes(**{"class": text(b"Date")})
    table = struct.pack(">2i", LIST | HAS_ATTRIBUTES, 2) + text(b"\xe9") + date
    names = struct.pack(">2i", TEXT, 2) + 2 * struct.pack(">2ic", CHAR, 1, b"a")
    about = {"names": names, "class": text(b"data.frame"), "row.names": struct.pack(">4i", INTEGER, 2, MISSING_IN_R, -1)}
    return b"X\n" + struct.pack(">3i", 2, 0, 0) + table + attributes(**about)


def _image() -> bytes:
    """A TIFF with one gray pixel."""
    tags = ((256, 1), (257, 1), (258, 8), (259, 1), (262, 1), (273, 8), (277, 1), (278, 1), (279, 1))
    return b"II*\0" + struct.pack("<IQH", 16, 0, len(tags)) + b"".join(struct.pack("<HHII", tag, 4, 1, n) for tag, n in tags) + bytes(4)


def _workbook() -> bytes:
    """A sheet with a date, because the library loads the dates of Python at the first one."""
    form = "http://schemas.openxmlformats.org/"
    main, office = f"{form}spreadsheetml/2006/main", f"{form}officeDocument/2006/relationships"

    def relation(kind: str, target: str) -> str:
        one = f'<Relationship Id="a" Type="{office}/{kind}" Target="{target}"/>'
        return f'<Relationships xmlns="{form}package/2006/relationships">{one}</Relationships>'

    sheets = '<sheets><sheet name="a" sheetId="1" r:id="a"/></sheets>'
    parts = {
        "_rels/.rels": relation("officeDocument", "xl/workbook.xml"),
        "xl/_rels/workbook.xml.rels": relation("worksheet", "worksheets/a.xml"),
        "xl/workbook.xml": f'<workbook xmlns="{main}" xmlns:r="{office}">{sheets}</workbook>',
        "xl/styles.xml": f'<styleSheet xmlns="{main}"><cellXfs><xf numFmtId="14"/></cellXfs></styleSheet>',
        "xl/worksheets/a.xml": f'<worksheet xmlns="{main}"><sheetData><row><c s="0"><v>2</v></c></row></sheetData></worksheet>',
    }
    out = io.BytesIO()
    with ZipFile(out, "w") as file:
        for name, text in parts.items():
            file.writestr(name, text)
    return out.getvalue()


def _parquet() -> bytes:
    """One row with a text and a number."""
    folder = MemoryFileSystem()
    with duckdb.connect(config=CONFIG) as engine:
        engine.register_filesystem(folder)
        engine.execute("COPY (SELECT 'x' AS a, 1 AS b) TO 'memory://a.parquet' (FORMAT parquet, COMPRESSION zstd)")
    made: bytes = folder.cat_file("/a.parquet")
    return made


def _datafile() -> bytes:
    """A table of Stata with one number, in the form of its version 8."""
    head = struct.pack("<4BhI81x18x", 113, 2, 1, 0, 1, 1)
    about = struct.pack("<B33s4x12s33x81x5x", 255, b"a", b"%td")
    return head + about + struct.pack("<d", 1)


def _bgzf(data: bytes) -> bytes:
    """One block with the data, and the empty one that ends a file."""
    packer = zlib.compressobj(wbits=-15)
    packed = packer.compress(data) + packer.flush()
    head = struct.pack("<4BI2BH2sHH", 31, 139, 8, 4, 0, 0, 255, 6, b"BC", 2, len(packed) + 25)
    return (
        head
        + packed
        + struct.pack("<II", zlib.crc32(data), len(data))
        + bytes.fromhex("1f8b08040000000000ff0600424302001b0003000000000000000000")
    )


def _alignments() -> bytes:
    """One read of one base."""
    read = struct.pack("<iiBBHHHiiii", 0, 0, 2, 60, 4681, 1, 0, 1, -1, -1, 0) + b"r\0" + struct.pack("<I", 1 << 4) + b"\x10\x20"
    return _bgzf(b"BAM\1" + struct.pack("<iii", 0, 1, 2) + b"a\0" + struct.pack("<i", 9) + struct.pack("<i", len(read)) + read)


def _nifti() -> bytes:
    head = bytearray(352)
    struct.pack_into("<i", head, 0, 348)
    struct.pack_into("<8h", head, 40, 3, 1, 1, 1, 1, 1, 1, 1)
    struct.pack_into("<2h", head, 70, 2, 8)
    struct.pack_into("<f", head, 108, 352)
    struct.pack_into("<2h", head, 252, 0, 1)
    struct.pack_into("<12f", head, 280, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0)
    head[344:348] = b"n+1\0"
    return bytes(head) + b"\1"


def _slice(form: str) -> bytes:
    """A slice with one voxel."""
    one = Dataset()
    one.file_meta = FileMetaDataset()
    one.file_meta.TransferSyntaxUID, one.file_meta.MediaStorageSOPInstanceUID = ExplicitVRLittleEndian, UID("1.2")
    one.file_meta.MediaStorageSOPClassUID = one.SOPClassUID = UID("1.2.840.10008.5.1.4.1.1.2")
    one.SOPInstanceUID, one.SeriesInstanceUID, one.Modality = "1.2", "1.3", "CT"
    one.Rows = one.Columns = one.SamplesPerPixel = 1
    one.BitsAllocated, one.BitsStored, one.HighBit, one.PixelRepresentation = 16, 16, 15, 0
    one.PhotometricInterpretation, one.SliceThickness = "MONOCHROME2", 1
    one.PixelSpacing, one.ImagePositionPatient, one.ImageOrientationPatient = [1, 1], [0, 0, 0], [1, 0, 0, 0, 1, 0]
    one.RescaleSlope, one.RescaleIntercept = 1, 0
    one.PixelData = b"\1\0"
    if form == RLELossless:
        one.compress(RLELossless)
    out = io.BytesIO()
    one.save_as(out, enforce_file_format=True)
    return out.getvalue()


# The C library loads the table of a set of characters from a file at its first use, and keeps it while a converter is open. These are the
# sets that a file of SAS, SPSS, or Stata can name. The platform does not have each of them.
_SETS = (
    *(f"WINDOWS-{page}" for page in range(1250, 1259)),
    *(f"ISO-8859-{part}" for part in range(1, 16)),
    *(f"CP{page}" for page in (437, 720, 737, 775, 850, 852, 855, 857, 858, *range(860, 867), 869, 874, 921, 922, 932, 936, 949, 950)),
    *("BIG-5", "EUC-CN", "EUC-JP", "EUC-KR", "EUC-TW", "GB18030", "GBK", "SHIFT_JIS", "KOI8-R", "KOI8-U", "MACINTOSH", "IBM037"),
)
_open_converter = ctypes.CDLL(None).iconv_open
_open_converter.restype = ctypes.c_void_p
_CONVERTERS = [_open_converter(b"UTF-8", name.encode()) for name in _SETS]

for _pack in (bytes, gzip.compress, bz2.compress, lzma.compress):
    for _read in (Read("facts", 1), Read("rows", 1, columns=(0, 1), count=1)):
        answer_of(Held(_pack(_r_file())), "a.rds", _read, Report())

if b"1900-01-02" not in answer_of(Held(_workbook()), "", Read("rows", 1, None, "a", columns=(0,), count=1), Report()):
    raise RuntimeError("the date of the workbook did not load")

for _read in (Read("facts", 1), Read("rows", 1, columns=(0,), count=1)):
    answer_of(Held(_datafile()), "", _read, Report())

for _study in (_records(), *(_file(layout) for layout in ("dense", "csr_matrix", "csc_matrix"))):
    for _kind, _name in _READS:
        for _region in (None, Region("X_umap", (0, 1), (0, 0))):
            answer_of(Held(_study), "", Read(_kind, 1, _region, _name), Report())
    _filters = (Filter(OfColumn("text", TextIs("contains", "é")), False), Filter(OfColumn("b", InSet(("0", "1"))), False))
    answer_of(Held(_study), "", Read("aggregate", 1, by="group", measures=("a", "masked"), filters=_filters), Report())

_question = Read("aggregate", 1, table="", by="a", measures=("b",), filters=(Filter(OfColumn("b", InSet(("1",))), False),))
for _name, _table in (("a.parquet", _parquet()), ("a.csv", b"a,b\nx,1\n"), ("a.tsv.gz", gzip.compress(b"a\tb\nx\t1\n"))):
    answer_of(Held(_table), _name, Read("facts", 1), Report())
    if b'"name": "x", "count": 1' not in answer_of(Held(_table), _name, _question, Report()):
        raise RuntimeError("the question about a table did not load")

for _name, _data, _table_name in (
    ("sets.gmt", b"Set\tdescription\tGene\n", "Sets"),
    (
        "abundance.biom",
        b'{"matrix_type":"sparse","shape":[1,1],"rows":[{"id":"Taxon"}],"columns":[{"id":"Sample"}],"data":[[0,0,1]]}',
        "Abundance",
    ),
    ("reads.fastq.gz", gzip.compress(b"@Read\nAC\n+\nII\n"), "Quality by position"),
):
    for _read in (
        Read("facts", 1),
        Read("rows", 1, name=_table_name, columns=(0,), count=1),
        Read("aggregate", 1, table=_table_name),
    ):
        answer_of(Held(_data), _name, _read, Report())

for _name in charset.python_encoding.values():
    codecs.lookup(_name)

_place = (Place("a", 1, 1),)
_text = b"##fileformat=VCFv4.2\n#CHROM\tPOS\tID\tREF\tALT\tQUAL\tFILTER\tINFO\tFORMAT\ts\na\t1\t.\tA\tC\t9\tPASS\tEND=1\tGT:DP\t0/1:2\n"
_voxel = InVolume(False, ((-1, -1, 0), (1, -1, 0), (0, 2, 0)), None, "axial", "label", ())
for _data, _asked, _told in (
    (_alignments(), Read("coverage", 1, about=Coverage(_place, 0, 1)), b'"reads": 1'),
    (_text, Read("variants", 1, about=Variants(_place, ())), b'"snvs": 1'),
    (_bgzf(_text), Read("variants", 1, about=Variants(_place, ())), b'"snvs": 1'),
    (_nifti(), Read("volume", 1, about=_voxel), b'"mean": 1.0'),
    (gzip.compress(_nifti()), Read("volume", 1, about=_voxel), b'"mean": 1.0'),
    (_slice(ExplicitVRLittleEndian), Read("volume", 1, about=_voxel), b'"mean": 1.0'),
    (_slice(RLELossless), Read("volume", 1, about=_voxel), b'"mean": 1.0'),
):
    if _told not in answer_of(Held(_data), "", _asked, Report()):
        raise RuntimeError("the numbers of a genome or a volume did not load")

# The library of the images starts its threads at the first pixels, and a fork has no threads. Thus this process reads the facts only.
# One format is enough, because the library is one file.
answer_of(Held(_image()), "", Read("facts", 1), Report())
jpeg(np.zeros((1, 1, 3), "u1"))
picture.warm()
_pixels = np.zeros((40, 40))
_pixels[14:24, 14:24] = 1
if objects(_pixels, 6, 20).size != 1:
    raise RuntimeError("the search for objects did not load")
