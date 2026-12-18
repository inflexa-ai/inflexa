#!/usr/bin/env python3
"""Smoke test for the Python `pydicom` package.

Fully self-contained: no input files, no network, no packages beyond pydicom
and numpy. Exercises synthetic DICOM creation, disk round-trip, metadata access,
and pixel-array Hounsfield Unit rescaling, then exits 0 only if every check
passes:

    python3 pydicom.py
"""
import os
import sys

_here = os.path.dirname(os.path.abspath(__file__))
sys.path = [p for p in sys.path if p not in ("", ".") and os.path.abspath(p) != _here]

try:
    import pydicom
    from pydicom.dataset import Dataset, FileDataset, FileMetaDataset
    from pydicom.uid import CTImageStorage, ExplicitVRLittleEndian, generate_uid
except ImportError:
    print("FAIL: package 'pydicom' is not installed")
    sys.exit(1)

import tempfile


def _version(mod, dist):
    v = getattr(mod, "__version__", None)
    if v:
        return v
    try:
        import importlib.metadata as m

        return m.version(dist)
    except Exception:
        return "unknown"


print(f"pydicom version: {_version(pydicom, 'pydicom')}")

failures = 0


def run_test(name, fn):
    global failures
    try:
        fn()
    except Exception as e:  # noqa: BLE001 - any failure is a test failure
        failures += 1
        print(f"  FAIL {name}: {e}")
    else:
        print(f"  ok   {name}")


def _build_synthetic_ct(path):
    rows, cols = 32, 32
    raw = bytearray()
    for r in range(rows):
        for c in range(cols):
            val = 1200 if (8 <= r < 24 and 8 <= c < 24) else 200
            raw.extend(val.to_bytes(2, byteorder="little", signed=True))

    file_meta = FileMetaDataset()
    file_meta.MediaStorageSOPClassUID = CTImageStorage
    file_meta.MediaStorageSOPInstanceUID = generate_uid()
    file_meta.TransferSyntaxUID = ExplicitVRLittleEndian
    file_meta.ImplementationClassUID = generate_uid()

    ds = FileDataset(path, {}, file_meta=file_meta, preamble=b"\0" * 128)
    ds.SOPClassUID = file_meta.MediaStorageSOPClassUID
    ds.SOPInstanceUID = file_meta.MediaStorageSOPInstanceUID
    ds.Modality = "CT"
    ds.PatientID = "SYNTH-SMOKE-001"
    ds.StudyInstanceUID = generate_uid()
    ds.SeriesInstanceUID = generate_uid()
    ds.Rows = rows
    ds.Columns = cols
    ds.SamplesPerPixel = 1
    ds.PhotometricInterpretation = "MONOCHROME2"
    ds.BitsAllocated = 16
    ds.BitsStored = 16
    ds.HighBit = 15
    ds.PixelRepresentation = 1
    ds.RescaleIntercept = -1024.0
    ds.RescaleSlope = 1.0
    ds.PixelSpacing = [0.75, 0.75]
    ds.SliceThickness = 2.5
    ds.PixelData = bytes(raw)
    return ds


def test_dataset_tags():
    ds = Dataset()
    ds.Modality = "CT"
    ds.SliceThickness = 2.5
    assert ds.Modality == "CT"
    assert float(ds.SliceThickness) == 2.5


def test_dicom_round_trip():
    fd, path = tempfile.mkstemp(suffix=".dcm")
    os.close(fd)
    try:
        src = _build_synthetic_ct(path)
        src.save_as(path, enforce_file_format=True)
        assert os.path.getsize(path) > 0
        reloaded = pydicom.dcmread(path)
        assert reloaded.Modality == "CT"
        assert reloaded.Rows == 32 and reloaded.Columns == 32
        assert len(reloaded.PixelData) == 32 * 32 * 2
        assert [float(v) for v in reloaded.PixelSpacing] == [0.75, 0.75]
    finally:
        if os.path.exists(path):
            os.remove(path)


def test_pixel_array_and_hu_rescale():
    try:
        import numpy as np
    except ImportError:
        return
    fd, path = tempfile.mkstemp(suffix=".dcm")
    os.close(fd)
    try:
        _build_synthetic_ct(path).save_as(path, enforce_file_format=True)
        ds = pydicom.dcmread(path)
        arr = ds.pixel_array
        assert arr.shape == (32, 32)
        hu = arr.astype(np.float64) * float(ds.RescaleSlope) + float(ds.RescaleIntercept)
        assert float(hu[16, 16]) == 176.0
        assert float(hu[0, 0]) == -824.0
    finally:
        if os.path.exists(path):
            os.remove(path)


run_test("dataset tag creation and access", test_dataset_tags)
run_test("synthetic CT DICOM write and read", test_dicom_round_trip)
run_test("pixel array decode and HU rescale", test_pixel_array_and_hu_rescale)

if failures > 0:
    print(f"FAIL: {failures} test(s) failed")
    sys.exit(1)
print("PASS: all pydicom smoke tests passed")
