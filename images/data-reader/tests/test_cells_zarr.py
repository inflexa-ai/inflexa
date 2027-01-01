"""Tests for Zarr v2 and v3 AnnData, MuData, and SpatialData cell studies."""

import gzip
import json
import struct
from pathlib import Path
from typing import Any

import numpy as np
import pytest

from tests.client import Answer, Reader
from tests.host import Host

CELLS = 6
GENES = 3
# Sparse matrix (6 cells x 3 genes):
#   gene 0 (CD3E): [0, 5, 0, 0, 3, 6]
#   gene 1 (MS4A1): [2, 0, 0, 4, 0, 7]
#   gene 2 (NKG7): [0, 0, 1, 0, 0, 0]
DENSE = np.array(
    [
        [0.0, 2.0, 0.0],
        [5.0, 0.0, 0.0],
        [0.0, 0.0, 1.0],
        [0.0, 4.0, 0.0],
        [3.0, 0.0, 0.0],
        [6.0, 7.0, 0.0],
    ],
    dtype="<f4",
)
CELL_TYPES = ["B", "T", "NK", "B", "T", "B"]
UMAP = np.array([[0.0, 1.0], [1.0, 2.0], [2.0, 0.5], [0.2, 1.1], [1.2, 2.2], [0.1, 0.9]], dtype="<f4")


def _encode_vlen_utf8(items: list[str]) -> bytes:
    parts = [struct.pack("<I", len(items))]
    for item in items:
        encoded = item.encode("utf-8")
        parts.append(struct.pack("<I", len(encoded)))
        parts.append(encoded)
    return b"".join(parts)


def _v3_group(attrs: dict[str, Any] | None = None, consolidated: dict[str, Any] | None = None) -> bytes:
    node: dict[str, Any] = {"zarr_format": 3, "node_type": "group", "attributes": attrs or {}}
    if consolidated is not None:
        node["consolidated_metadata"] = {"kind": "inline", "must_understand": False, "metadata": consolidated}
    return json.dumps(node).encode()


def _v3_array(
    shape: list[int],
    chunks: list[int],
    dtype: str,
    *,
    compress: bool = False,
    vlen: bool = False,
    attrs: dict[str, Any] | None = None,
) -> bytes:
    codecs: list[dict[str, Any]] = [{"name": "vlen-utf8"} if vlen else {"name": "bytes", "configuration": {"endian": "little"}}]
    if compress:
        codecs.append({"name": "gzip", "configuration": {"level": 1}})
    return json.dumps(
        {
            "zarr_format": 3,
            "node_type": "array",
            "shape": shape,
            "data_type": "string" if vlen else dtype,
            "chunk_grid": {"name": "regular", "configuration": {"chunk_shape": chunks}},
            "chunk_key_encoding": {"name": "default", "configuration": {"separator": "/"}},
            "fill_value": "" if vlen else 0,
            "codecs": codecs,
            "attributes": attrs or {},
        }
    ).encode()


def _write_anndata_v3(
    root: Path,
    *,
    layout: str = "csr_matrix",
    chunk_nnz: int = 3,
    compress: bool = False,
    use_layers_fallback: bool = False,
    use_raw_fallback: bool = False,
    symbols: list[str] | None = None,
) -> None:
    def put(rel: str, data: bytes) -> None:
        target = root / rel
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(data)

    def pack(data: bytes) -> bytes:
        return gzip.compress(data) if compress else data

    put("zarr.json", _v3_group({"encoding-type": "anndata", "encoding-version": "0.1.0"}))
    put("obs/zarr.json", _v3_group({"encoding-type": "dataframe", "_index": "_index", "column-order": ["cell_type", "score", "qc_pass"]}))
    put("obs/_index/zarr.json", _v3_array([CELLS], [CELLS], "string", vlen=True))
    put("obs/_index/c/0", _encode_vlen_utf8([f"C{i}" for i in range(CELLS)]))

    # Categorical cell_type
    put("obs/cell_type/zarr.json", _v3_group({"encoding-type": "categorical"}))
    cats = ["B", "NK", "T"]
    put("obs/cell_type/categories/zarr.json", _v3_array([len(cats)], [len(cats)], "string", vlen=True))
    put("obs/cell_type/categories/c/0", _encode_vlen_utf8(cats))
    codes = np.array([cats.index(c) for c in CELL_TYPES], dtype="<i1")
    put("obs/cell_type/codes/zarr.json", _v3_array([CELLS], [CELLS], "int8"))
    put("obs/cell_type/codes/c/0", codes.tobytes())

    # Nullable floating score
    put("obs/score/zarr.json", _v3_group({"encoding-type": "nullable-floating"}))
    put("obs/score/values/zarr.json", _v3_array([CELLS], [CELLS], "float32"))
    put("obs/score/values/c/0", np.array([1.5, 2.5, 3.5, 4.5, 5.5, 6.5], dtype="<f4").tobytes())
    put("obs/score/mask/zarr.json", _v3_array([CELLS], [CELLS], "bool"))
    put("obs/score/mask/c/0", np.array([False, False, True, False, False, False], dtype="?").tobytes())

    # Nullable boolean qc_pass
    put("obs/qc_pass/zarr.json", _v3_group({"encoding-type": "nullable-boolean"}))
    put("obs/qc_pass/values/zarr.json", _v3_array([CELLS], [CELLS], "bool"))
    put("obs/qc_pass/values/c/0", np.array([True, False, True, True, False, True], dtype="?").tobytes())
    put("obs/qc_pass/mask/zarr.json", _v3_array([CELLS], [CELLS], "bool"))
    put("obs/qc_pass/mask/c/0", np.array([False, False, False, True, False, False], dtype="?").tobytes())

    # var (with optional alternate gene_symbols column)
    var_cols = ["gene_symbols"] if symbols is not None else []
    var_ids = ["ENSG001", "ENSG002", "ENSG003"] if symbols is not None else ["CD3E", "MS4A1", "NKG7"]
    var_base = "raw/var" if use_raw_fallback else "var"
    if use_raw_fallback:
        put("var/zarr.json", _v3_group({"encoding-type": "dataframe", "_index": "_index", "column-order": []}))
        put("var/_index/zarr.json", _v3_array([GENES], [GENES], "string", vlen=True))
        put("var/_index/c/0", _encode_vlen_utf8(["CD3E", "MS4A1", "NKG7"]))
        put("raw/zarr.json", _v3_group({}))
    put(f"{var_base}/zarr.json", _v3_group({"encoding-type": "dataframe", "_index": "_index", "column-order": var_cols}))
    put(f"{var_base}/_index/zarr.json", _v3_array([GENES], [GENES], "string", vlen=True))
    put(f"{var_base}/_index/c/0", _encode_vlen_utf8(var_ids))
    if symbols is not None:
        put(f"{var_base}/gene_symbols/zarr.json", _v3_array([GENES], [GENES], "string", vlen=True))
        put(f"{var_base}/gene_symbols/c/0", _encode_vlen_utf8(symbols))

    # obsm/X_umap
    put("obsm/zarr.json", _v3_group({}))
    put("obsm/X_umap/zarr.json", _v3_array([CELLS, 2], [CELLS, 2], "float32"))
    put("obsm/X_umap/c/0/0", UMAP.tobytes())

    # Matrix X (or layers/counts or raw/X)
    mat_path = "raw/X" if use_raw_fallback else "layers/counts" if use_layers_fallback else "X"
    if use_layers_fallback:
        put("layers/zarr.json", _v3_group({}))

    if layout == "dense":
        put(f"{mat_path}/zarr.json", _v3_array([CELLS, GENES], [3, 2], "float32", compress=compress))
        for r in range(2):
            for c in range(2):
                chunk = np.zeros((3, 2), dtype="<f4")
                sub = DENSE[r * 3 : (r + 1) * 3, c * 2 : (c + 1) * 2]
                chunk[: sub.shape[0], : sub.shape[1]] = sub
                put(f"{mat_path}/c/{r}/{c}", pack(chunk.tobytes()))
    elif layout == "csr_matrix":
        indptr = [0]
        indices: list[int] = []
        data: list[float] = []
        for row in range(CELLS):
            for col in range(GENES):
                val = float(DENSE[row, col])
                if val != 0.0:
                    indices.append(col)
                    data.append(val)
            indptr.append(len(indices))
        nnz = len(indices)
        put(f"{mat_path}/zarr.json", _v3_group({"encoding-type": "csr_matrix", "shape": [CELLS, GENES]}))
        put(f"{mat_path}/indptr/zarr.json", _v3_array([CELLS + 1], [CELLS + 1], "int32", compress=compress))
        put(f"{mat_path}/indptr/c/0", pack(np.array(indptr, dtype="<i4").tobytes()))
        put(f"{mat_path}/indices/zarr.json", _v3_array([nnz], [chunk_nnz], "int32", compress=compress))
        put(f"{mat_path}/data/zarr.json", _v3_array([nnz], [chunk_nnz], "float32", compress=compress))
        for c in range((nnz + chunk_nnz - 1) // chunk_nnz):
            idx_chunk = np.zeros(chunk_nnz, dtype="<i4")
            dat_chunk = np.zeros(chunk_nnz, dtype="<f4")
            sl = slice(c * chunk_nnz, min(nnz, (c + 1) * chunk_nnz))
            idx_chunk[: sl.stop - sl.start] = indices[sl]
            dat_chunk[: sl.stop - sl.start] = data[sl]
            put(f"{mat_path}/indices/c/{c}", pack(idx_chunk.tobytes()))
            put(f"{mat_path}/data/c/{c}", pack(dat_chunk.tobytes()))
    elif layout == "csc_matrix":
        indptr = [0]
        indices = []
        data = []
        for col in range(GENES):
            for row in range(CELLS):
                val = float(DENSE[row, col])
                if val != 0.0:
                    indices.append(row)
                    data.append(val)
            indptr.append(len(indices))
        nnz = len(indices)
        put(f"{mat_path}/zarr.json", _v3_group({"encoding-type": "csc_matrix", "shape": [CELLS, GENES]}))
        put(f"{mat_path}/indptr/zarr.json", _v3_array([GENES + 1], [GENES + 1], "int32", compress=compress))
        put(f"{mat_path}/indptr/c/0", pack(np.array(indptr, dtype="<i4").tobytes()))
        put(f"{mat_path}/indices/zarr.json", _v3_array([nnz], [chunk_nnz], "int32", compress=compress))
        put(f"{mat_path}/data/zarr.json", _v3_array([nnz], [chunk_nnz], "float32", compress=compress))
        for c in range((nnz + chunk_nnz - 1) // chunk_nnz):
            idx_chunk = np.zeros(chunk_nnz, dtype="<i4")
            dat_chunk = np.zeros(chunk_nnz, dtype="<f4")
            sl = slice(c * chunk_nnz, min(nnz, (c + 1) * chunk_nnz))
            idx_chunk[: sl.stop - sl.start] = indices[sl]
            dat_chunk[: sl.stop - sl.start] = data[sl]
            put(f"{mat_path}/indices/c/{c}", pack(idx_chunk.tobytes()))
            put(f"{mat_path}/data/c/{c}", pack(dat_chunk.tobytes()))


def _grant_folder(host: Host, files_root: Path, folder_name: str, first_file: str) -> str:
    base = files_root / folder_name
    all_paths = sorted(p.relative_to(files_root).as_posix() for p in base.rglob("*") if p.is_file())
    first = f"{folder_name}/{first_file}"
    ordered = [first, *[p for p in all_paths if p != first]]
    return host.grant(*ordered)


def _read_zarr(reader: Reader, host: Host, files: Path, folder_name: str, first_file: str, kind: str, **asked: Any) -> Answer:
    return reader.read(_grant_folder(host, files, folder_name, first_file), kind, **asked)


@pytest.mark.parametrize("layout", ["csr_matrix", "csc_matrix", "dense"])
@pytest.mark.parametrize("compress", [False, True])
def test_anndata_v3_layouts_and_columns(reader: Reader, host: Host, files: Path, layout: str, compress: bool) -> None:
    name = f"anndata_{layout}_{int(compress)}.zarr"
    _write_anndata_v3(files / name, layout=layout, compress=compress, symbols=["CD3E", "MS4A1", "NKG7"])

    facts = _read_zarr(reader, host, files, name, "zarr.json", "facts").json
    assert (facts["viewer"], facts["cells"], facts["features"], facts["index"]) == ("cells", CELLS, GENES, "_index")
    assert [m["name"] for m in facts["maps"]] == ["X_umap"]
    assert {c["name"]: c["kind"] for c in facts["columns"]} == {"cell_type": "groups", "score": "values", "qc_pass": "groups"}

    umap = _read_zarr(reader, host, files, name, "zarr.json", "map", map="X_umap").arrays
    np.testing.assert_allclose(umap["x"], UMAP[:, 0])
    np.testing.assert_allclose(umap["y"], UMAP[:, 1])

    # Alternate gene_symbols search and read (both symbol and Ensembl ID resolve to the same feature).
    assert _read_zarr(reader, host, files, name, "zarr.json", "features", text="ms4").json["names"] == ["MS4A1"]
    np.testing.assert_allclose(
        _read_zarr(reader, host, files, name, "zarr.json", "feature", feature="MS4A1", part=0).arrays["values"], DENSE[:, 1]
    )
    np.testing.assert_allclose(
        _read_zarr(reader, host, files, name, "zarr.json", "feature", feature="ENSG001", part=0).arrays["values"], DENSE[:, 0]
    )

    # Nullable floating column has NaN at masked index 2.
    scores = _read_zarr(reader, host, files, name, "zarr.json", "column", column="score").arrays["values"]
    assert np.isnan(scores[2])
    assert scores[0] == pytest.approx(1.5)

    # Nullable boolean column has -1 at masked index 3.
    qc = _read_zarr(reader, host, files, name, "zarr.json", "column", column="qc_pass")
    assert qc.json["names"] == ["False", "True"]
    assert int(qc.arrays["codes"][3]) == -1

    # Server-side group aggregation works identically to HDF5.
    agg = _read_zarr(
        reader,
        host,
        files,
        name,
        "zarr.json",
        "aggregate",
        table=None,
        by="cell_type",
        measures=["MS4A1"],
        filters=[],
        part=0,
    ).json
    assert agg["rows"] == CELLS
    by_group = {group["name"]: group for group in agg["groups"]}
    assert by_group["B"]["count"] == 3
    assert by_group["B"]["measures"][0]["sum"] == pytest.approx(13.0)
    assert by_group["B"]["measures"][0]["above"] == 3
    assert by_group["T"]["measures"][0]["sum"] == pytest.approx(0.0)


def test_csr_lazily_skips_unhit_data_chunks(reader: Reader, host: Host, files: Path) -> None:
    """NKG7 appears only in chunk 1 (nnz position 2), so chunks 0 and 2 of X/data are never fetched."""
    name = "csr_lazy.zarr"
    _write_anndata_v3(files / name, layout="csr_matrix", chunk_nnz=2)
    # Remove chunk 0 and chunk 3 of X/data; NKG7 only lives in chunk 1 (index 2).
    (files / name / "X/data/c/0").unlink()
    (files / name / "X/data/c/3").unlink()

    values = _read_zarr(reader, host, files, name, "zarr.json", "feature", feature="NKG7", part=0).arrays["values"]
    np.testing.assert_allclose(values, DENSE[:, 2])


def test_layers_and_raw_fallbacks(reader: Reader, host: Host, files: Path) -> None:
    _write_anndata_v3(files / "fallback_layers.zarr", layout="dense", use_layers_fallback=True)
    values = _read_zarr(reader, host, files, "fallback_layers.zarr", "zarr.json", "feature", feature="MS4A1", part=0).arrays["values"]
    np.testing.assert_allclose(values, DENSE[:, 1])

    _write_anndata_v3(files / "fallback_raw.zarr", layout="dense", use_raw_fallback=True)
    raw_values = _read_zarr(reader, host, files, "fallback_raw.zarr", "zarr.json", "feature", feature="MS4A1", part=0).arrays["values"]
    np.testing.assert_allclose(raw_values, DENSE[:, 1])


def test_anndata_v2_store(reader: Reader, host: Host, files: Path) -> None:
    name = "anndata_v2.zarr"
    root = files / name

    def put(rel: str, data: bytes) -> None:
        target = root / rel
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(data)

    put(".zgroup", json.dumps({"zarr_format": 2}).encode())
    put(".zattrs", json.dumps({"encoding-type": "anndata", "encoding-version": "0.1.0"}).encode())
    put("obs/.zgroup", json.dumps({"zarr_format": 2}).encode())
    put("obs/.zattrs", json.dumps({"encoding-type": "dataframe", "_index": "_index", "column-order": []}).encode())
    put(
        "obs/_index/.zarray",
        json.dumps(
            {
                "zarr_format": 2,
                "shape": [CELLS],
                "chunks": [CELLS],
                "dtype": "|O",
                "compressor": None,
                "fill_value": "",
                "order": "C",
                "filters": [{"id": "vlen-utf8"}],
            }
        ).encode(),
    )
    put("obs/_index/0", _encode_vlen_utf8([f"C{i}" for i in range(CELLS)]))

    put("var/.zgroup", json.dumps({"zarr_format": 2}).encode())
    put("var/.zattrs", json.dumps({"encoding-type": "dataframe", "_index": "_index", "column-order": []}).encode())
    put(
        "var/_index/.zarray",
        json.dumps(
            {
                "zarr_format": 2,
                "shape": [GENES],
                "chunks": [GENES],
                "dtype": "|O",
                "compressor": None,
                "fill_value": "",
                "order": "C",
                "filters": [{"id": "vlen-utf8"}],
            }
        ).encode(),
    )
    put("var/_index/0", _encode_vlen_utf8(["CD3E", "MS4A1", "NKG7"]))

    put(
        "X/.zarray",
        json.dumps(
            {
                "zarr_format": 2,
                "shape": [CELLS, GENES],
                "chunks": [CELLS, GENES],
                "dtype": "<f4",
                "compressor": {"id": "gzip", "level": 1},
                "fill_value": 0,
                "order": "C",
                "filters": None,
            }
        ).encode(),
    )
    put("X/0.0", gzip.compress(DENSE.tobytes()))

    facts = _read_zarr(reader, host, files, name, ".zgroup", "facts").json
    assert (facts["viewer"], facts["cells"], facts["features"]) == ("cells", CELLS, GENES)
    values = _read_zarr(reader, host, files, name, ".zgroup", "feature", feature="CD3E", part=0).arrays["values"]
    np.testing.assert_allclose(values, DENSE[:, 0])


def test_spatialdata_and_mudata_zarr_stores(reader: Reader, host: Host, files: Path) -> None:
    # SpatialData store with table under tables/table
    sdata = "spatial.zarr"
    (files / sdata).mkdir(parents=True, exist_ok=True)
    (files / sdata / "zarr.json").write_bytes(_v3_group({"spatialdata_attrs": {"version": "0.2"}}))
    (files / sdata / "tables").mkdir(exist_ok=True)
    (files / sdata / "tables" / "zarr.json").write_bytes(_v3_group({}))
    _write_anndata_v3(files / sdata / "tables" / "table", layout="csr_matrix")

    s_facts = _read_zarr(reader, host, files, sdata, "zarr.json", "facts").json
    assert (s_facts["viewer"], s_facts["cells"], s_facts["features"]) == ("cells", CELLS, GENES)
    np.testing.assert_allclose(
        _read_zarr(reader, host, files, sdata, "zarr.json", "feature", feature="MS4A1", part=0).arrays["values"], DENSE[:, 1]
    )

    # MuData store with rna + prot modalities
    mdata = "multi.zarr"
    (files / mdata).mkdir(parents=True, exist_ok=True)
    (files / mdata / "zarr.json").write_bytes(_v3_group({"encoding-type": "mudata", "encoding-version": "0.1.0"}))
    (files / mdata / "mod").mkdir(exist_ok=True)
    (files / mdata / "mod" / "zarr.json").write_bytes(_v3_group({}))
    _write_anndata_v3(files / mdata / "mod" / "rna", layout="csr_matrix")
    _write_anndata_v3(files / mdata / "mod" / "prot", layout="dense")

    m_facts = _read_zarr(reader, host, files, mdata, "zarr.json", "facts").json
    assert (m_facts["viewer"], m_facts["cells"], m_facts["features"]) == ("cells", CELLS, GENES * 2)
    assert "rna:X_umap" in [m["name"] for m in m_facts["maps"]]
    assert "prot:X_umap" in [m["name"] for m in m_facts["maps"]]
    np.testing.assert_allclose(
        _read_zarr(reader, host, files, mdata, "zarr.json", "feature", feature="rna:MS4A1", part=0).arrays["values"], DENSE[:, 1]
    )


def test_anndata_v3_sharded_dense_array(reader: Reader, host: Host, files: Path) -> None:
    """Zarr v3 sharding_indexed arrays decode inner chunks via range reads and treat sentinel entries as fill."""
    name = "anndata_sharded.zarr"
    _write_anndata_v3(files / name, layout="dense")
    # Replace X with a single [6, 4] shard split into 2x2 inner chunks of [3, 2].
    x_dir = files / name / "X"
    for child in (x_dir / "c").rglob("*"):
        if child.is_file():
            child.unlink()
    meta = {
        "zarr_format": 3,
        "node_type": "array",
        "shape": [CELLS, GENES],
        "data_type": "float32",
        "chunk_grid": {"name": "regular", "configuration": {"chunk_shape": [6, 4]}},
        "chunk_key_encoding": {"name": "default", "configuration": {"separator": "/"}},
        "fill_value": 0,
        "codecs": [
            {
                "name": "sharding_indexed",
                "configuration": {
                    "chunk_shape": [3, 2],
                    "codecs": [
                        {"name": "bytes", "configuration": {"endian": "little"}},
                        {"name": "gzip", "configuration": {"level": 1}},
                    ],
                    "index_codecs": [{"name": "bytes", "configuration": {"endian": "little"}}],
                    "index_location": "end",
                },
            }
        ],
        "attributes": {},
    }
    (x_dir / "zarr.json").write_bytes(json.dumps(meta).encode())

    sentinel = (1 << 64) - 1
    body = bytearray()
    index = np.full((4, 2), sentinel, dtype="<u8")
    for r in range(2):
        for c in range(2):
            sub = DENSE[r * 3 : (r + 1) * 3, c * 2 : (c + 1) * 2]
            # Leave an all-zero inner chunk absent in the shard index to exercise fill handling.
            if not np.any(sub):
                continue
            chunk = np.zeros((3, 2), dtype="<f4")
            chunk[: sub.shape[0], : sub.shape[1]] = sub
            encoded = gzip.compress(chunk.tobytes())
            flat = r * 2 + c
            index[flat, 0] = len(body)
            index[flat, 1] = len(encoded)
            body.extend(encoded)
    body.extend(index.tobytes())
    shard_file = x_dir / "c" / "0" / "0"
    shard_file.parent.mkdir(parents=True, exist_ok=True)
    shard_file.write_bytes(bytes(body))

    for col, gene in enumerate(["CD3E", "MS4A1", "NKG7"]):
        values = _read_zarr(reader, host, files, name, "zarr.json", "feature", feature=gene, part=0).arrays["values"]
        np.testing.assert_allclose(values, DENSE[:, col])


def test_hostile_zarr_metadata_is_refused(reader: Reader, host: Host, files: Path) -> None:
    name = "bad.zarr"
    (files / name).mkdir(parents=True, exist_ok=True)
    (files / name / "zarr.json").write_bytes(b"{not valid json")
    answer = _read_zarr(reader, host, files, name, "zarr.json", "facts")
    assert answer.refusal == (422, "unsupported")
