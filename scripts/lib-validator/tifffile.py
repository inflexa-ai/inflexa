#!/usr/bin/env python3
"""Smoke test for the Python `tifffile` package.

Fully self-contained: no input files, no network, no packages beyond tifffile
and numpy. Exercises tiled RGB and multi-resolution pyramidal TIFF creation and
offline read, then exits 0 only if every check passes:

    python3 tifffile.py
"""
import os
import sys

_here = os.path.dirname(os.path.abspath(__file__))
sys.path = [p for p in sys.path if p not in ("", ".") and os.path.abspath(p) != _here]

try:
    import numpy as np
    import tifffile
except ImportError:
    print("FAIL: package 'tifffile' is not installed")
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


print(f"tifffile version: {_version(tifffile, 'tifffile')}")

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


def test_array_round_trip():
    arr = np.arange(64 * 64, dtype=np.uint16).reshape((64, 64))
    fd, path = tempfile.mkstemp(suffix=".tif")
    os.close(fd)
    try:
        tifffile.imwrite(path, arr, compression="zlib")
        reloaded = tifffile.imread(path)
        assert reloaded.shape == (64, 64)
        assert reloaded.dtype == np.uint16
        assert np.array_equal(arr, reloaded)
    finally:
        if os.path.exists(path):
            os.remove(path)


def test_pyramidal_tiled_rgb_tiff():
    base = np.full((256, 256, 3), 240, dtype=np.uint8)
    base[64:192, 64:192] = [180, 110, 165]
    fd, path = tempfile.mkstemp(suffix=".tif")
    os.close(fd)
    try:
        with tifffile.TiffWriter(path) as tif:
            tif.write(base, subifds=2, tile=(64, 64), photometric="rgb", compression="zlib")
            tif.write(base[::2, ::2], subfiletype=1, tile=(64, 64), photometric="rgb", compression="zlib")
            tif.write(base[::4, ::4], subfiletype=1, tile=(64, 64), photometric="rgb", compression="zlib")

        with tifffile.TiffFile(path) as tif:
            levels = tif.series[0].levels
            assert [lv.shape for lv in levels] == [(256, 256, 3), (128, 128, 3), (64, 64, 3)]
            thumb = levels[-1].asarray()
            assert thumb.shape == (64, 64, 3)
            assert tuple(int(c) for c in thumb[32, 32]) == (180, 110, 165)
            assert tuple(int(c) for c in thumb[0, 0]) == (240, 240, 240)
    finally:
        if os.path.exists(path):
            os.remove(path)


run_test("uint16 compressed TIFF round-trip", test_array_round_trip)
run_test("pyramidal tiled RGB TIFF write and sub-IFD read", test_pyramidal_tiled_rgb_tiff)

if failures > 0:
    print(f"FAIL: {failures} test(s) failed")
    sys.exit(1)
print("PASS: all tifffile smoke tests passed")
