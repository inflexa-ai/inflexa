#!/usr/bin/env python3
"""Smoke test for the Python `scikit-image` package (imported as `skimage`).

Fully self-contained: no input files, no network, no packages beyond
scikit-image and numpy. Exercises color conversion, Otsu tissue thresholding,
connected-component regionprops, and Laplacian focus variance, then exits 0
only if every check passes:

    python3 scikit-image.py
"""
import os
import sys

_here = os.path.dirname(os.path.abspath(__file__))
sys.path = [p for p in sys.path if p not in ("", ".") and os.path.abspath(p) != _here]

try:
    import numpy as np
    import skimage
    from skimage import color, filters, measure, morphology
except ImportError:
    print("FAIL: package 'scikit-image' is not installed")
    sys.exit(1)


def _version(mod, dist):
    v = getattr(mod, "__version__", None)
    if v:
        return v
    try:
        import importlib.metadata as m

        return m.version(dist)
    except Exception:
        return "unknown"


print(f"scikit-image version: {_version(skimage, 'scikit-image')}")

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


def _synthetic_slide_patch():
    img = np.full((128, 128, 3), 240, dtype=np.uint8)
    img[24:72, 24:72] = [170, 95, 160]
    img[80:112, 80:112] = [140, 75, 145]
    return img


def test_rgb2gray_and_otsu():
    gray = color.rgb2gray(_synthetic_slide_patch())
    assert gray.shape == (128, 128)
    thresh = float(filters.threshold_otsu(gray))
    mask = gray < thresh
    frac = float(mask.mean())
    assert 0.15 < frac < 0.30


def test_connected_components_and_morphology():
    gray = color.rgb2gray(_synthetic_slide_patch())
    mask = gray < filters.threshold_otsu(gray)
    cleaned = morphology.remove_small_objects(mask, max_size=15)
    labels = measure.label(cleaned)
    props = measure.regionprops(labels)
    assert len(props) == 2
    areas = sorted(p.area for p in props)
    assert areas == [32 * 32, 48 * 48]


def test_laplacian_focus_variance():
    gray = color.rgb2gray(_synthetic_slide_patch())
    sharp_var = float(np.var(filters.laplace(gray)))
    blurred = filters.gaussian(gray, sigma=3.0)
    blur_var = float(np.var(filters.laplace(blurred)))
    assert sharp_var > blur_var > 0.0


run_test("rgb2gray and Otsu tissue threshold", test_rgb2gray_and_otsu)
run_test("connected components and morphology", test_connected_components_and_morphology)
run_test("Laplacian focus variance sharpness ordering", test_laplacian_focus_variance)

if failures > 0:
    print(f"FAIL: {failures} test(s) failed")
    sys.exit(1)
print("PASS: all scikit-image smoke tests passed")
