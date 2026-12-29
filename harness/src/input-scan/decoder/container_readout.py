"""Header readouts that only a parser of the whole container can produce.

The HDF5 families spread object structure across the file, and a PDF stream can
decompress to far more memory than the file holds. Parsing either is the exposure
the sandbox exists to contain. Every other readout the input scan needs reads a
bounded prefix or document, and runs in the harness process.

Reads one path per argument and writes one JSON object per line to stdout:
``{"path": ..., "fields": {...}}``, plus an ``"unavailable"`` key when the
container could not be read.
"""

from __future__ import annotations

import json
import os
import sys

HDF5_MAGIC = b"\x89HDF\r\n\x1a\n"

# A user block can come before the magic, as in each .h5mu file that mudata writes, thus the suffix decides too.
HDF5_SUFFIXES = (".h5", ".hdf5", ".h5ad", ".h5mu", ".h5seurat", ".loom", ".cool", ".mcool")

MAX_FIELD_CHARS = 200
MAX_NAMES_REPORTED = 12
MAX_ROOT_KEYS = 20
MAX_REASON_CHARS = 80
CUT_MARK = "… (cut)"

PDF_MAGIC = b"%PDF-"

# A PDF is read whole; past this it is not read at all.
DOCUMENT_BYTE_CAP = 33_554_432

HDF5_PROBES = ("X", "obs", "var", "matrix", "layers")


def clip(text: str, limit: int = MAX_FIELD_CHARS) -> str:
    """One line, cut at a space with a mark, by the rule of `cutText` in `lib/text.ts`."""
    line = " ".join(str(text).split())
    if len(line) <= limit:
        return line
    head = line[: limit - len(CUT_MARK)]
    space = len(head) if line[len(head)] == " " else head.rfind(" ")
    return (head[:space] if space >= len(head) // 2 else head).rstrip() + CUT_MARK


def reason(exc: BaseException) -> str:
    return type(exc).__name__ + ": " + clip(str(exc), MAX_REASON_CHARS)


def join_names(names: list) -> str:
    whole = [" ".join(str(name).split()) for name in names[:MAX_NAMES_REPORTED]]
    joined = ", ".join(whole)
    if len(joined) <= MAX_FIELD_CHARS and len(names) <= MAX_NAMES_REPORTED:
        return joined
    end = 0
    for at, name in enumerate(whole):
        longer = end + (2 if at else 0) + len(name)
        if longer + len(CUT_MARK) > MAX_FIELD_CHARS:
            return joined[:end] + CUT_MARK if at else clip(joined)
        end = longer
    return joined[:end] + CUT_MARK


def hdf5_fields(path: str) -> dict:
    try:
        import h5py
    except ImportError:
        return {"unavailable": "h5py is not installed in this sandbox"}
    try:
        with h5py.File(path, "r") as handle:
            keys = list(handle.keys())
            fields = {"rootKeys": join_names(keys[:MAX_ROOT_KEYS]), "rootKeyCount": len(keys)}
            for probe in HDF5_PROBES:
                shape = getattr(handle.get(probe), "shape", None)
                if shape:
                    fields[probe + "Shape"] = "x".join(str(extent) for extent in shape)
            return fields
    except Exception as exc:
        return {"unavailable": "hdf5 read failed: " + clip(str(exc), MAX_REASON_CHARS)}


def pdf_fields(path: str) -> dict:
    if os.path.getsize(path) > DOCUMENT_BYTE_CAP:
        return {"unavailable": "document larger than the readout's byte cap"}
    try:
        from pypdf import PdfReader
    except ImportError:
        return {"unavailable": "pypdf is not installed in this sandbox"}
    try:
        pages = PdfReader(path).pages
        text = pages[0].extract_text() or "" if len(pages) else ""
        return {"pageCount": len(pages), "firstPageText": clip(text)}
    except Exception as exc:
        return {"unavailable": "pdf read failed: " + clip(str(exc), MAX_REASON_CHARS)}


def reader_for(path: str, magic: bytes):
    """The reader a path belongs to, by container magic first and extension second."""
    if magic.startswith(HDF5_MAGIC):
        return hdf5_fields
    if magic.startswith(PDF_MAGIC):
        return pdf_fields
    lowered = path.lower()
    if lowered.endswith(HDF5_SUFFIXES):
        return hdf5_fields
    if lowered.endswith(".pdf"):
        return pdf_fields
    return None


def describe(path: str) -> dict:
    with open(path, "rb") as handle:
        magic = handle.read(len(HDF5_MAGIC))
    reader = reader_for(path, magic)
    if reader is None:
        return {"unavailable": "not a container this decoder reads"}
    return reader(path)


def render(path: str) -> str:
    try:
        fields = describe(path)
    except Exception as exc:
        fields = {"unavailable": reason(exc)}
    note = fields.pop("unavailable", None)
    record = {"path": path, "fields": fields}
    if note:
        record["unavailable"] = note
    try:
        return json.dumps(record)
    except Exception as exc:
        return json.dumps({"path": path, "fields": {}, "unavailable": reason(exc)})


def main(paths: list) -> int:
    for path in paths:
        try:
            line = render(path)
        except Exception as exc:
            line = json.dumps({"path": str(path), "fields": {}, "unavailable": reason(exc)})
        sys.stdout.write(line + "\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
