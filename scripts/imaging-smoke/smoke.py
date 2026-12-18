#!/usr/bin/env python3
"""Drive offline synthetic DICOM and pyramidal TIFF feature extraction through
a live sandbox-server /exec API and capture observed provenance frames.

Zero model calls, zero external network access. Expects the sandbox container
to have pydicom, SimpleITK, tifffile, and scikit-image mounted read-only in
/mnt/libs/farm and SANDBOX_EGRESS_FIREWALL=1 active.
"""
from __future__ import annotations

import argparse
import json
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any

MOUNT_ROOT = "/workspace/analysis"
ANALYSIS_ID = "analysis-imaging-smoke"
RUN_ID = "run-imaging-smoke"
STEP_ID = "step-imaging"
OUT_REL_DIR = f"runs/{RUN_ID}/{STEP_ID}/output"
OUT_ABS_DIR = f"{MOUNT_ROOT}/{OUT_REL_DIR}"


def _http_json(
    url: str,
    token: str,
    *,
    method: str = "GET",
    payload: dict[str, Any] | None = None,
    timeout: int = 30,
) -> tuple[int, dict[str, Any]]:
    data = json.dumps(payload).encode("utf-8") if payload is not None else None
    headers = {"Authorization": f"Bearer {token}"}
    if data is not None:
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    try:
        with opener.open(req, timeout=timeout) as resp:
            return resp.status, json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as err:
        raw = err.read().decode("utf-8", errors="replace")
        try:
            return err.code, json.loads(raw)
        except json.JSONDecodeError:
            return err.code, {"raw": raw}


def run_exec(
    port: int,
    token: str,
    exec_id: str,
    command: list[str],
    *,
    cwd: str = MOUNT_ROOT,
    timeout_sec: int = 60,
) -> dict[str, Any]:
    base = f"http://127.0.0.1:{port}"
    code, body = _http_json(
        f"{base}/exec",
        token,
        method="POST",
        payload={
            "execId": exec_id,
            "command": command,
            "cwd": cwd,
            "timeoutSeconds": timeout_sec,
        },
    )
    if code != 202:
        raise RuntimeError(f"POST /exec ({exec_id}) failed with HTTP {code}: {body}")

    deadline = time.monotonic() + timeout_sec + 15
    while time.monotonic() < deadline:
        pcode, pbody = _http_json(f"{base}/exec/{exec_id}?since=0", token)
        if pcode != 200:
            raise RuntimeError(f"GET /exec/{exec_id} failed with HTTP {pcode}: {pbody}")
        result = pbody.get("result")
        if result is not None:
            return result
        time.sleep(0.1)
    raise TimeoutError(f"timed out waiting for exec {exec_id}")


def _assert_ok(label: str, result: dict[str, Any]) -> None:
    rc = result.get("exitCode")
    if rc != 0:
        raise RuntimeError(
            f"{label} exited with code {rc}\n"
            f"stdout:\n{result.get('stdout', '')}\n"
            f"stderr:\n{result.get('stderr', '')}"
        )


def _layers_for(frame: dict[str, Any], key: str, abs_path: str) -> list[str]:
    for entry in frame.get(key) or []:
        if entry.get("path") == abs_path:
            return sorted(str(layer) for layer in (entry.get("layers") or []))
    return []


SETUP_SCRIPT = f"""
import hashlib, json, os
import numpy as np
import pydicom
from pydicom.dataset import FileDataset, FileMetaDataset
from pydicom.uid import CTImageStorage, ExplicitVRLittleEndian, generate_uid
import tifffile

inputs_dir = "{MOUNT_ROOT}/data/inputs"
outputs_dir = "{OUT_ABS_DIR}"
os.makedirs(inputs_dir, exist_ok=True)
os.makedirs(outputs_dir, exist_ok=True)

# 1. Synthetic CT DICOM slice (64x64 int16 with a higher-attenuation lesion ROI)
rng = np.random.default_rng(2026)
pixels = rng.integers(50, 350, size=(64, 64), dtype=np.int16)
pixels[16:48, 16:48] += 700
pixels[24:40, 24:40] += 300

dcm_path = os.path.join(inputs_dir, "synthetic_ct.dcm")
file_meta = FileMetaDataset()
file_meta.MediaStorageSOPClassUID = CTImageStorage
file_meta.MediaStorageSOPInstanceUID = "1.2.826.0.1.3680043.8.498.1077001"
file_meta.TransferSyntaxUID = ExplicitVRLittleEndian
file_meta.ImplementationClassUID = "1.2.826.0.1.3680043.8.498.1077000"

ds = FileDataset(dcm_path, {{}}, file_meta=file_meta, preamble=b"\\0" * 128)
ds.SOPClassUID = file_meta.MediaStorageSOPClassUID
ds.SOPInstanceUID = file_meta.MediaStorageSOPInstanceUID
ds.Modality = "CT"
ds.PatientID = "SYNTH-CASE-001"
ds.StudyInstanceUID = "1.2.826.0.1.3680043.8.498.1077002"
ds.SeriesInstanceUID = "1.2.826.0.1.3680043.8.498.1077003"
ds.Rows, ds.Columns = pixels.shape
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
ds.PixelData = pixels.tobytes()
ds.save_as(dcm_path, enforce_file_format=True)

# 2. Synthetic 3-level pyramidal tiled RGB TIFF (512x512 -> 256x256 -> 128x128)
wsi_path = os.path.join(inputs_dir, "synthetic_wsi.tif")
base = np.full((512, 512, 3), 240, dtype=np.uint8)
base[80:360, 96:416] = [182, 108, 168]
base[160:280, 176:336] = [122, 62, 134]
with tifffile.TiffWriter(wsi_path, bigtiff=False) as tif:
    tif.write(base, subifds=2, tile=(128, 128), photometric="rgb", compression="zlib")
    tif.write(base[::2, ::2], subfiletype=1, tile=(128, 128), photometric="rgb", compression="zlib")
    tif.write(base[::4, ::4], subfiletype=1, tile=(128, 128), photometric="rgb", compression="zlib")

def digest(path):
    h = hashlib.sha256()
    with open(path, "rb") as fh:
        while chunk := fh.read(65536):
            h.update(chunk)
    return {{"hash": f"sha256:{{h.hexdigest()}}", "size": os.path.getsize(path)}}

print(json.dumps({{
    "data/inputs/synthetic_ct.dcm": digest(dcm_path),
    "data/inputs/synthetic_wsi.tif": digest(wsi_path),
}}))
"""

EGRESS_CHECK_SCRIPT = """
import socket, sys
s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
s.settimeout(1.5)
try:
    s.connect(("1.1.1.1", 443))
except OSError as exc:
    print(f"egress blocked as expected: {exc}")
    sys.exit(0)
finally:
    s.close()
print("ERROR: outbound connection to 1.1.1.1:443 succeeded inside sandbox!", file=sys.stderr)
sys.exit(1)
"""

DICOM_PYDICOM_SCRIPT = f"""
import hashlib, json, os
import numpy as np
import pydicom

dcm_path = "{MOUNT_ROOT}/data/inputs/synthetic_ct.dcm"
out_path = "{OUT_ABS_DIR}/dicom_pydicom_features.json"

ds = pydicom.dcmread(dcm_path)
hu = ds.pixel_array.astype(np.float64) * float(ds.RescaleSlope) + float(ds.RescaleIntercept)
features = {{
    "library": "pydicom",
    "version": pydicom.__version__,
    "modality": str(ds.Modality),
    "rows": int(ds.Rows),
    "columns": int(ds.Columns),
    "pixel_spacing_mm": [float(v) for v in ds.PixelSpacing],
    "slice_thickness_mm": float(ds.SliceThickness),
    "hu_mean": round(float(hu.mean()), 4),
    "hu_std": round(float(hu.std()), 4),
    "hu_p10": round(float(np.percentile(hu, 10)), 4),
    "hu_p90": round(float(np.percentile(hu, 90)), 4),
    "high_attenuation_fraction": round(float((hu > -200.0).mean()), 4),
}}
payload = json.dumps(features, indent=2, sort_keys=True) + "\\n"
with open(out_path, "w", encoding="utf-8") as fh:
    fh.write(payload)
h = "sha256:" + hashlib.sha256(payload.encode("utf-8")).hexdigest()
print(json.dumps({{"features": features, "hash": h, "size": os.path.getsize(out_path)}}))
"""

DICOM_SITK_SCRIPT = f"""
import hashlib, json, os
import SimpleITK as sitk

dcm_path = "{MOUNT_ROOT}/data/inputs/synthetic_ct.dcm"
out_path = "{OUT_ABS_DIR}/dicom_sitk_features.json"

img = sitk.ReadImage(dcm_path)
stats = sitk.StatisticsImageFilter()
stats.Execute(img)
slice2d = img[:, :, 0] if img.GetDimension() == 3 and img.GetSize()[2] == 1 else img
smoothed = sitk.SmoothingRecursiveGaussian(sitk.Cast(slice2d, sitk.sitkFloat32), sigma=1.0)
grad = sitk.GradientMagnitude(smoothed)
grad_stats = sitk.StatisticsImageFilter()
grad_stats.Execute(grad)

features = {{
    "library": "SimpleITK",
    "version": sitk.__version__,
    "size": [int(v) for v in img.GetSize()],
    "spacing_mm": [round(float(v), 4) for v in img.GetSpacing()],
    "mean_hu": round(float(stats.GetMean()), 4),
    "std_hu": round(float(stats.GetSigma()), 4),
    "min_hu": round(float(stats.GetMinimum()), 4),
    "max_hu": round(float(stats.GetMaximum()), 4),
    "mean_gradient_mag": round(float(grad_stats.GetMean()), 4),
}}
payload = json.dumps(features, indent=2, sort_keys=True) + "\\n"
with open(out_path, "w", encoding="utf-8") as fh:
    fh.write(payload)
h = "sha256:" + hashlib.sha256(payload.encode("utf-8")).hexdigest()
print(json.dumps({{"features": features, "hash": h, "size": os.path.getsize(out_path)}}))
"""

WSI_TIFF_SCRIPT = f"""
import hashlib, json, os
import numpy as np
import skimage
from skimage import color, filters, measure, morphology
import tifffile

wsi_path = "{MOUNT_ROOT}/data/inputs/synthetic_wsi.tif"
out_path = "{OUT_ABS_DIR}/wsi_qc_features.json"

with tifffile.TiffFile(wsi_path) as tif:
    levels = [list(lv.shape) for lv in tif.series[0].levels]
    thumb = tif.series[0].levels[-1].asarray()

gray = color.rgb2gray(thumb)
otsu = float(filters.threshold_otsu(gray))
tissue_mask = morphology.remove_small_objects(gray < otsu, max_size=15)
regions = measure.regionprops(measure.label(tissue_mask))
lap_var = float(np.var(filters.laplace(gray)))

features = {{
    "libraries": {{"tifffile": tifffile.__version__, "scikit-image": skimage.__version__}},
    "pyramid_levels": levels,
    "otsu_threshold": round(otsu, 6),
    "tissue_fraction": round(float(tissue_mask.mean()), 6),
    "tissue_region_count": len(regions),
    "laplacian_focus_variance": round(lap_var, 6),
}}
payload = json.dumps(features, indent=2, sort_keys=True) + "\\n"
with open(out_path, "w", encoding="utf-8") as fh:
    fh.write(payload)
h = "sha256:" + hashlib.sha256(payload.encode("utf-8")).hexdigest()
print(json.dumps({{"features": features, "hash": h, "size": os.path.getsize(out_path)}}))
"""

WSI_OPENSLIDE_SCRIPT = f"""
import hashlib, json, os
import numpy as np
import openslide

wsi_path = "{MOUNT_ROOT}/data/inputs/synthetic_wsi.tif"
out_path = "{OUT_ABS_DIR}/wsi_openslide_features.json"

with openslide.OpenSlide(wsi_path) as slide:
    dims = [int(v) for v in slide.dimensions]
    level_count = int(slide.level_count)
    level_dims = [[int(x) for x in d] for d in slide.level_dimensions]
    region = np.asarray(slide.read_region((0, 0), level_count - 1, slide.level_dimensions[-1]))

features = {{
    "library": "openslide-python",
    "version": openslide.__version__,
    "library_version": openslide.__library_version__,
    "dimensions": dims,
    "level_count": level_count,
    "level_dimensions": level_dims,
    "region_shape": list(region.shape),
}}
payload = json.dumps(features, indent=2, sort_keys=True) + "\\n"
with open(out_path, "w", encoding="utf-8") as fh:
    fh.write(payload)
h = "sha256:" + hashlib.sha256(payload.encode("utf-8")).hexdigest()
print(json.dumps({{"features": features, "hash": h, "size": os.path.getsize(out_path)}}))
"""


def main() -> int:
    ap = argparse.ArgumentParser(description="Run offline imaging feature extraction via sandbox-server.")
    ap.add_argument("--port", type=int, required=True)
    ap.add_argument("--token", required=True)
    ap.add_argument("--out-bundle", required=True)
    ap.add_argument("--openslide", action="store_true", help="also exercise openslide-python + openslide-bin")
    args = ap.parse_args()

    # 1. Confirm outbound egress is blocked inside the running sandbox.
    egress = run_exec(args.port, args.token, "egress-check", ["python3", "-c", EGRESS_CHECK_SCRIPT], cwd="/workspace")
    _assert_ok("egress-check", egress)
    print(f"  ok   offline egress check ({egress['stdout'].strip()})")

    # 2. Create synthetic DICOM and pyramidal TIFF fixtures.
    setup = run_exec(args.port, args.token, "setup-fixtures", ["python3", "-c", SETUP_SCRIPT], cwd="/workspace")
    _assert_ok("setup-fixtures", setup)
    input_digests: dict[str, dict[str, Any]] = json.loads(setup["stdout"])
    for rel, meta in sorted(input_digests.items()):
        print(f"  ok   synthesized {rel} ({meta['size']} bytes, {meta['hash'][:23]}...)")

    # 3. Execute offline DICOM + WSI feature extraction steps and inspect provenance frames.
    executions: list[dict[str, Any]] = []
    specs = [
        ("dicom-pydicom", ["python3", "-c", DICOM_PYDICOM_SCRIPT], "data/inputs/synthetic_ct.dcm", f"{OUT_REL_DIR}/dicom_pydicom_features.json", ["inotify", "preload", "python"]),
        ("dicom-simpleitk", ["python3", "-c", DICOM_SITK_SCRIPT], "data/inputs/synthetic_ct.dcm", f"{OUT_REL_DIR}/dicom_sitk_features.json", ["inotify", "preload"]),
        ("wsi-tifffile-skimage", ["python3", "-c", WSI_TIFF_SCRIPT], "data/inputs/synthetic_wsi.tif", f"{OUT_REL_DIR}/wsi_qc_features.json", ["inotify", "preload", "python"]),
    ]
    if args.openslide:
        specs.append(
            ("wsi-openslide", ["python3", "-c", WSI_OPENSLIDE_SCRIPT], "data/inputs/synthetic_wsi.tif", f"{OUT_REL_DIR}/wsi_openslide_features.json", ["inotify", "preload"]),
        )

    for exec_id, cmd, expected_in_rel, expected_out_rel, expected_min_layers in specs:
        res = run_exec(args.port, args.token, exec_id, cmd)
        _assert_ok(exec_id, res)
        parsed = json.loads(res["stdout"])
        frame = res.get("provenance") or {}
        if frame.get("disabled"):
            raise RuntimeError(f"{exec_id}: sandbox reported provenance disabled")

        in_abs = f"{MOUNT_ROOT}/{expected_in_rel}"
        out_abs = f"{MOUNT_ROOT}/{expected_out_rel}"
        read_layers = _layers_for(frame, "reads", in_abs)
        write_layers = _layers_for(frame, "writes", out_abs)

        missing_layers = [layer for layer in expected_min_layers if layer not in read_layers]
        if missing_layers:
            raise RuntimeError(
                f"{exec_id}: expected read layers {expected_min_layers} for {in_abs}, got {read_layers}"
            )
        if not write_layers:
            raise RuntimeError(f"{exec_id}: expected write observation for {out_abs}, got none")

        print(
            f"  ok   {exec_id}: read={expected_in_rel} (layers={','.join(read_layers)}) -> "
            f"wrote={expected_out_rel} ({parsed['size']} bytes)"
        )
        executions.append(
            {
                "execId": exec_id,
                "command": ["python3", f"{exec_id}.py"],
                "exitCode": res["exitCode"],
                "durationMs": res.get("durationMs", 0),
                "provenance": frame,
                "expectedInput": expected_in_rel,
                "output": {
                    "path": expected_out_rel,
                    "hash": parsed["hash"],
                    "size": parsed["size"],
                    "features": parsed["features"],
                },
            }
        )

    bundle = {
        "analysisId": ANALYSIS_ID,
        "runId": RUN_ID,
        "stepId": STEP_ID,
        "mountRoot": MOUNT_ROOT,
        "inputs": input_digests,
        "executions": executions,
    }
    Path(args.out_bundle).write_text(json.dumps(bundle, indent=2) + "\n", encoding="utf-8")
    return 0


if __name__ == "__main__":
    sys.exit(main())
