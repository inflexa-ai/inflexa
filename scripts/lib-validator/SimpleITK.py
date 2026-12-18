#!/usr/bin/env python3
"""Smoke test for the Python `SimpleITK` package.

Fully self-contained: no input files, no network, no packages beyond SimpleITK.
Exercises 3D image creation, metadata spacing, intensity statistics, Gaussian
filtering, and offline file round-trip, then exits 0 only if every check passes:

    python3 SimpleITK.py
"""
import os
import sys

_here = os.path.dirname(os.path.abspath(__file__))
sys.path = [p for p in sys.path if p not in ("", ".") and os.path.abspath(p) != _here]

try:
    import SimpleITK as sitk
except ImportError:
    print("FAIL: package 'SimpleITK' is not installed")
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


print(f"SimpleITK version: {_version(sitk, 'SimpleITK')}")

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


def _make_volume():
    img = sitk.Image([16, 16, 8], sitk.sitkInt16)
    img.SetSpacing((0.75, 0.75, 2.5))
    for z in range(2, 6):
        for y in range(4, 12):
            for x in range(4, 12):
                img.SetPixel(x, y, z, 250)
    return img


def test_image_geometry_and_stats():
    img = _make_volume()
    assert img.GetSize() == (16, 16, 8)
    assert img.GetSpacing() == (0.75, 0.75, 2.5)
    stats = sitk.StatisticsImageFilter()
    stats.Execute(img)
    assert stats.GetMinimum() == 0.0
    assert stats.GetMaximum() == 250.0
    # 8*8*4 = 256 foreground voxels out of 16*16*8 = 2048 -> mean = 31.25
    assert abs(stats.GetMean() - 31.25) < 1e-6


def test_gaussian_smoothing_and_threshold():
    img = sitk.Cast(_make_volume(), sitk.sitkFloat32)
    smoothed = sitk.SmoothingRecursiveGaussian(img, sigma=1.0)
    assert smoothed.GetSize() == img.GetSize()
    mask = sitk.OtsuThreshold(smoothed, 0, 1)
    stats = sitk.StatisticsImageFilter()
    stats.Execute(mask)
    assert stats.GetSum() > 0


def test_dicom_and_nifti_round_trip():
    with tempfile.TemporaryDirectory() as tmp:
        # 2D slice DICOM round-trip via GDCM inside ITK
        dcm_path = os.path.join(tmp, "slice.dcm")
        sl = sitk.Image([32, 32], sitk.sitkInt16)
        sl.SetSpacing((0.5, 0.5))
        sl.SetPixel(16, 16, 400)
        sitk.WriteImage(sl, dcm_path)
        reloaded = sitk.ReadImage(dcm_path)
        assert reloaded.GetSize()[:2] == (32, 32)
        assert reloaded.GetPixel(16, 16, 0) == 400

        # 3D NIfTI round-trip
        nii_path = os.path.join(tmp, "vol.nii.gz")
        vol = _make_volume()
        sitk.WriteImage(vol, nii_path)
        vol2 = sitk.ReadImage(nii_path)
        assert vol2.GetSize() == (16, 16, 8)
        assert vol2.GetPixel(6, 6, 3) == 250


run_test("3D image geometry and statistics", test_image_geometry_and_stats)
run_test("Gaussian smoothing and Otsu threshold", test_gaussian_smoothing_and_threshold)
run_test("DICOM and NIfTI offline round-trip", test_dicom_and_nifti_round_trip)

if failures > 0:
    print(f"FAIL: {failures} test(s) failed")
    sys.exit(1)
print("PASS: all SimpleITK smoke tests passed")
