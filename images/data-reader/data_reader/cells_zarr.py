"""A study of cells from Zarr v2 and v3 stores (AnnData, MuData, and SpatialData tables)."""

import bz2
import json
import lzma
import math
import struct
import zlib
from collections.abc import Callable, Sequence
from dataclasses import dataclass
from functools import cache, partial
from typing import Any

import numpy as np

from data_reader import table
from data_reader.cells import Column, Index, Part, Study
from data_reader.errors import ReadError
from data_reader.hdf5 import Array, within
from data_reader.limits import MIB, PART_BYTES, READ_BYTES
from data_reader.matrix import Matrix, checked_starts, in_order, places_in
from data_reader.remote import Range, Remote
from data_reader.table import ColumnKind, Groups, Names, grouped

_META_BYTES = 4 * MIB
_CHUNK_BYTES = 64 * MIB
_STREAM_BATCH = 16
_SHARD_ENTRY_SIZE = 16
_MISSING_SHARD = (1 << 64) - 1
_MOST_FEATURES = 10_000_000

_V3_DTYPES: dict[str, str] = {
    "bool": "?",
    "int8": "i1",
    "int16": "i2",
    "int32": "i4",
    "int64": "i8",
    "uint8": "u1",
    "uint16": "u2",
    "uint32": "u4",
    "uint64": "u8",
    "float32": "f4",
    "float64": "f8",
}


class _ZarrFolder:
    """Read-only view over a Zarr v2 or v3 folder mapped into a single `Remote`."""

    def __init__(self, remote: Remote, files: Sequence[tuple[str, Range]]) -> None:
        self.remote = remote
        self.remote.files = [start for _, (start, _) in files]
        prefix = _root_prefix(files[0][0])
        self._files: dict[str, Range] = {}
        for path, span in files:
            rel = path.removeprefix(prefix) if prefix and path.startswith(prefix) else path
            self._files[rel.lstrip("/")] = span
        self.version: int = 3 if "zarr.json" in self._files else 2
        self._consolidated: dict[str, Any] | None = None
        self._load_consolidated()

    def _load_consolidated(self) -> None:
        if self.version == 3:
            root = self.read_json("zarr.json")
            if isinstance(root, dict):
                cons = root.get("consolidated_metadata")
                if isinstance(cons, dict) and isinstance(cons.get("metadata"), dict):
                    self._consolidated = {"": root, **{k.strip("/"): v for k, v in cons["metadata"].items() if isinstance(v, dict)}}
        elif ".zmetadata" in self._files:
            meta = self.read_json(".zmetadata")
            if isinstance(meta, dict) and isinstance(meta.get("metadata"), dict):
                self._consolidated = {k.lstrip("/"): v for k, v in meta["metadata"].items()}

    def span_of(self, rel: str) -> Range | None:
        return self._files.get(rel.lstrip("/"))

    def read_bytes(self, rel: str, limit: int = _CHUNK_BYTES) -> bytes | None:
        span = self.span_of(rel)
        if span is None:
            return None
        size = span[1] - span[0]
        if size > limit:
            raise ReadError("too-large", "source_bytes", needed=size)
        self.remote.seek(span[0])
        return self.remote.read(size)

    def read_range(self, rel: str, offset: int, length: int) -> bytes:
        span = self.span_of(rel)
        if span is None or offset < 0 or length < 0 or offset + length > span[1] - span[0]:
            raise ReadError("unsupported", "layout")
        if length > _CHUNK_BYTES:
            raise ReadError("too-large", "source_bytes", needed=length)
        self.remote.seek(span[0] + offset)
        return self.remote.read(length)

    def read_json(self, rel: str) -> Any:
        key = rel.lstrip("/")
        if self._consolidated is not None and key in self._consolidated:
            return self._consolidated[key]
        raw = self.read_bytes(key, _META_BYTES)
        if raw is None:
            return None
        try:
            return json.loads(raw)
        except (ValueError, UnicodeDecodeError) as error:
            raise ReadError("unsupported", "layout") from error

    def node_meta(self, path: str) -> dict[str, Any] | None:
        key = path.strip("/")
        if self.version == 3:
            if self._consolidated is not None and key in self._consolidated:
                node = self._consolidated[key]
                return node if isinstance(node, dict) else None
            rel = f"{key}/zarr.json" if key else "zarr.json"
            node = self.read_json(rel)
            return node if isinstance(node, dict) else None
        # Zarr v2: distinguish array vs group.
        arr_key = f"{key}/.zarray" if key else ".zarray"
        arr = self.read_json(arr_key)
        if isinstance(arr, dict):
            attrs = self.read_json(f"{key}/.zattrs" if key else ".zattrs")
            return {"node_type": "array", "meta": arr, "attributes": attrs if isinstance(attrs, dict) else {}}
        grp_key = f"{key}/.zgroup" if key else ".zgroup"
        grp = self.read_json(grp_key)
        if isinstance(grp, dict):
            attrs = self.read_json(f"{key}/.zattrs" if key else ".zattrs")
            return {"node_type": "group", "attributes": attrs if isinstance(attrs, dict) else {}}
        return None

    def is_group(self, path: str) -> bool:
        node = self.node_meta(path)
        return node is not None and node.get("node_type") == "group"

    def is_array(self, path: str) -> bool:
        node = self.node_meta(path)
        return node is not None and node.get("node_type") == "array"

    def attrs(self, path: str) -> dict[str, Any]:
        node = self.node_meta(path)
        if node is None:
            return {}
        raw = node.get("attributes")
        return raw if isinstance(raw, dict) else {}

    def children(self, path: str) -> list[str]:
        prefix = f"{path.strip('/')}/" if path.strip("/") else ""
        names: set[str] = set()
        sources = list(self._files.keys())
        if self._consolidated is not None:
            sources.extend(self._consolidated.keys())
        for key in sources:
            if not key.startswith(prefix):
                continue
            rest = key[len(prefix) :]
            head, sep, _ = rest.partition("/")
            if sep and head and not head.startswith("."):
                names.add(head)
        return sorted(names)

    def array(self, path: str) -> "_ZarrArray":
        node = self.node_meta(path)
        if node is None or node.get("node_type") != "array":
            raise ReadError("unsupported", "layout")
        return _ZarrArray(self, path.strip("/"), node)


@dataclass
class _ShardSpec:
    inner_shape: tuple[int, ...]
    inner_codecs: list[dict[str, Any]]
    index_codecs: list[dict[str, Any]]
    index_at_start: bool


class _ZarrArray:
    """Bounded reader for a Zarr v2 or v3 chunked array (including v3 indexed shards)."""

    def __init__(self, store: _ZarrFolder, path: str, node: dict[str, Any]) -> None:
        self.store = store
        self.path = path
        self.attrs: dict[str, Any] = node.get("attributes", {}) if isinstance(node.get("attributes"), dict) else {}
        self.is_vlen_utf8 = False
        self._shard: _ShardSpec | None = None
        self._codecs: list[dict[str, Any]] = []
        self._order = "C"
        self._separator = "/" if store.version == 3 else "."
        self._v3_key_prefix = "c/" if store.version == 3 else ""
        self._fill: Any = 0
        self._shard_indices: dict[tuple[int, ...], Array] = {}

        if store.version == 3:
            self._init_v3(node)
        else:
            self._init_v2(node["meta"])

    def _init_v3(self, node: dict[str, Any]) -> None:
        raw_shape = node.get("shape")
        if not isinstance(raw_shape, list) or not all(isinstance(s, int) and s >= 0 for s in raw_shape):
            raise ReadError("unsupported", "layout")
        self.shape = tuple(raw_shape)
        grid = node.get("chunk_grid")
        if not isinstance(grid, dict) or grid.get("name") != "regular":
            raise ReadError("unsupported", "layout")
        cfg = grid.get("configuration")
        raw_chunks = cfg.get("chunk_shape") if isinstance(cfg, dict) else None
        if (
            not isinstance(raw_chunks, list)
            or len(raw_chunks) != len(self.shape)
            or not all(isinstance(c, int) and c > 0 for c in raw_chunks)
        ):
            raise ReadError("unsupported", "layout")
        self.chunks = tuple(raw_chunks)

        key_enc = node.get("chunk_key_encoding")
        if isinstance(key_enc, dict):
            name = key_enc.get("name", "default")
            raw_kcfg = key_enc.get("configuration")
            kcfg: dict[str, Any] = raw_kcfg if isinstance(raw_kcfg, dict) else {}
            self._separator = str(kcfg.get("separator", "/" if name == "default" else "."))
            self._v3_key_prefix = "c/" if name == "default" else ""

        dtype_name = node.get("data_type")
        if dtype_name == "string":
            self.is_vlen_utf8 = True
            self.dtype = np.dtype("O")
            self._fill = ""
        elif isinstance(dtype_name, str) and dtype_name in _V3_DTYPES:
            self.dtype = np.dtype("<" + _V3_DTYPES[dtype_name])
            self._fill = _parse_fill(node.get("fill_value", 0), self.dtype)
        else:
            raise ReadError("unsupported", "layout")

        codecs = node.get("codecs")
        if not isinstance(codecs, list):
            raise ReadError("unsupported", "layout")
        self._codecs = [c for c in codecs if isinstance(c, dict)]
        for codec in self._codecs:
            cname = codec.get("name")
            raw_ccfg = codec.get("configuration")
            ccfg: dict[str, Any] = raw_ccfg if isinstance(raw_ccfg, dict) else {}
            if cname == "bytes" and not self.is_vlen_utf8:
                endian = ccfg.get("endian", "little")
                prefix = ">" if endian == "big" else "<"
                self.dtype = np.dtype(prefix + self.dtype.str[1:])
            elif cname == "vlen-utf8":
                self.is_vlen_utf8 = True
                self.dtype = np.dtype("O")
            elif cname == "sharding_indexed":
                inner_shape = ccfg.get("chunk_shape")
                inner_codecs = ccfg.get("codecs")
                index_codecs = ccfg.get("index_codecs")
                if (
                    not isinstance(inner_shape, list)
                    or len(inner_shape) != len(self.shape)
                    or not isinstance(inner_codecs, list)
                    or not isinstance(index_codecs, list)
                ):
                    raise ReadError("unsupported", "layout")
                for ic in inner_codecs:
                    if isinstance(ic, dict) and ic.get("name") == "bytes" and not self.is_vlen_utf8:
                        raw_icfg = ic.get("configuration")
                        icfg: dict[str, Any] = raw_icfg if isinstance(raw_icfg, dict) else {}
                        prefix = ">" if icfg.get("endian", "little") == "big" else "<"
                        self.dtype = np.dtype(prefix + self.dtype.str[1:])
                    elif isinstance(ic, dict) and ic.get("name") == "vlen-utf8":
                        self.is_vlen_utf8 = True
                        self.dtype = np.dtype("O")
                self._shard = _ShardSpec(
                    inner_shape=tuple(int(x) for x in inner_shape),
                    inner_codecs=[c for c in inner_codecs if isinstance(c, dict)],
                    index_codecs=[c for c in index_codecs if isinstance(c, dict)],
                    index_at_start=ccfg.get("index_location") == "start",
                )

    def _init_v2(self, meta: dict[str, Any]) -> None:
        raw_shape = meta.get("shape")
        raw_chunks = meta.get("chunks")
        if (
            not isinstance(raw_shape, list)
            or not isinstance(raw_chunks, list)
            or len(raw_shape) != len(raw_chunks)
            or not all(isinstance(s, int) and s >= 0 for s in raw_shape)
            or not all(isinstance(c, int) and c > 0 for c in raw_chunks)
        ):
            raise ReadError("unsupported", "layout")
        self.shape = tuple(raw_shape)
        self.chunks = tuple(raw_chunks)
        self._separator = str(meta.get("dimension_separator", "."))
        self._order = str(meta.get("order", "C"))
        if self._order not in ("C", "F"):
            raise ReadError("unsupported", "layout")
        raw_dtype = meta.get("dtype")
        filters = meta.get("filters") or []
        if any(isinstance(f, dict) and f.get("id") == "vlen-utf8" for f in filters):
            self.is_vlen_utf8 = True
            self.dtype = np.dtype("O")
            self._fill = ""
        else:
            if not isinstance(raw_dtype, str):
                raise ReadError("unsupported", "layout")
            try:
                self.dtype = np.dtype(raw_dtype)
            except TypeError as error:
                raise ReadError("unsupported", "layout") from error
            self._fill = _parse_fill(meta.get("fill_value", 0), self.dtype)

        compressor = meta.get("compressor")
        if isinstance(compressor, dict):
            self._codecs = [compressor]

    @property
    def ndim(self) -> int:
        return len(self.shape)

    def chunk_key(self, coords: tuple[int, ...]) -> str:
        joined = self._separator.join(str(c) for c in coords) if coords else "0"
        if self.store.version == 3:
            suffix = f"{self._v3_key_prefix}{joined}" if coords else "c"
            return f"{self.path}/{suffix}" if self.path else suffix
        return f"{self.path}/{joined}" if self.path else joined

    def storage_bytes(self) -> int:
        """Total compressed byte size across all present chunks of this array."""
        prefix = f"{self.path}/" if self.path else ""
        total = 0
        for rel, span in self.store._files.items():
            if not rel.startswith(prefix):
                continue
            rest = rel[len(prefix) :]
            if rest in ("zarr.json", ".zarray", ".zattrs", ".zgroup"):
                continue
            total += span[1] - span[0]
        return total

    def chunk_span(self, coords: tuple[int, ...]) -> Range | None:
        return self.store.span_of(self.chunk_key(coords))

    def read_chunk(self, coords: tuple[int, ...]) -> Array:
        if self._shard is not None:
            return self._read_sharded_chunk(coords)
        raw = self.store.read_bytes(self.chunk_key(coords), _CHUNK_BYTES)
        if raw is None:
            return np.full(self.chunks, self._fill, dtype=self.dtype)
        return _decode_chunk(raw, self.chunks, self.dtype, self._codecs, self.is_vlen_utf8, self._order)

    def _read_sharded_chunk(self, shard_coords: tuple[int, ...]) -> Array:
        spec = self._shard
        if spec is None:
            raise ReadError("unsupported", "layout")
        rel = self.chunk_key(shard_coords)
        span = self.store.span_of(rel)
        if span is None:
            return np.full(self.chunks, self._fill, dtype=self.dtype)
        inner_grid = tuple(math.ceil(c / ic) for c, ic in zip(self.chunks, spec.inner_shape, strict=True))
        index = self._shard_index(rel, span, shard_coords, inner_grid, spec)
        out = np.full(self.chunks, self._fill, dtype=self.dtype)
        ranges: list[tuple[tuple[int, ...], int, int]] = []
        for idx_coords in np.ndindex(inner_grid):
            flat = int(np.ravel_multi_index(idx_coords, inner_grid))
            offset, nbytes = int(index[flat, 0]), int(index[flat, 1])
            if offset == _MISSING_SHARD and nbytes == _MISSING_SHARD:
                continue
            ranges.append((idx_coords, offset, nbytes))
        if ranges:
            self.store.remote.plan([(span[0] + off, span[0] + off + nb) for _, off, nb in ranges])
        for idx_coords, offset, nbytes in ranges:
            raw = self.store.read_range(rel, offset, nbytes)
            decoded = _decode_chunk(raw, spec.inner_shape, self.dtype, spec.inner_codecs, self.is_vlen_utf8, "C")
            slices = tuple(
                slice(ic * isize, min((ic + 1) * isize, csize))
                for ic, isize, csize in zip(idx_coords, spec.inner_shape, self.chunks, strict=True)
            )
            trimmed = tuple(slice(0, s.stop - s.start) for s in slices)
            out[slices] = decoded[trimmed]
        return out

    def _shard_index(
        self,
        rel: str,
        span: Range,
        shard_coords: tuple[int, ...],
        inner_grid: tuple[int, ...],
        spec: _ShardSpec,
    ) -> Array:
        cached = self._shard_indices.get(shard_coords)
        if cached is not None:
            return cached
        n_inner = math.prod(inner_grid)
        # Estimate index byte size (raw u64 pairs + optional 4-byte crc32c trailer).
        has_crc = any(c.get("name") == "crc32c" for c in spec.index_codecs)
        idx_bytes = n_inner * _SHARD_ENTRY_SIZE + (4 if has_crc else 0)
        file_len = span[1] - span[0]
        if idx_bytes > file_len:
            raise ReadError("unsupported", "layout")
        offset = 0 if spec.index_at_start else file_len - idx_bytes
        raw = self.store.read_range(rel, offset, idx_bytes)
        decoded = _decode_chunk(raw, (n_inner, 2), np.dtype("<u8"), spec.index_codecs, False, "C")
        self._shard_indices[shard_coords] = decoded
        return decoded

    def read_1d(self, start: int = 0, stop: int | None = None) -> Array:
        if self.ndim != 1:
            raise ReadError("unsupported", "layout")
        end = self.shape[0] if stop is None else min(stop, self.shape[0])
        if start < 0 or start > end:
            raise ReadError("unsupported", "layout")
        if start == end:
            return np.empty(0, dtype=self.dtype)
        csize = self.chunks[0]
        first_c, last_c = start // csize, (end - 1) // csize
        spans = [s for c in range(first_c, last_c + 1) if (s := self.chunk_span((c,))) is not None]
        if spans and self._shard is None:
            self.store.remote.plan(spans)
        out = np.empty(end - start, dtype=self.dtype)
        for c in range(first_c, last_c + 1):
            c_start = c * csize
            lo = max(start, c_start)
            hi = min(end, c_start + csize)
            chunk = self.read_chunk((c,))
            out[lo - start : hi - start] = chunk[lo - c_start : hi - c_start]
        return out

    def read_2d_cols(self, col_start: int, col_stop: int) -> Array:
        if self.ndim != 2:
            raise ReadError("unsupported", "layout")
        rows, cols = self.shape
        col_stop = min(col_stop, cols)
        out = np.empty((rows, col_stop - col_start), dtype=self.dtype)
        rc, cc = self.chunks
        c0, c1 = col_start // cc, max(0, (col_stop - 1) // cc)
        nr = math.ceil(rows / rc)
        spans = [s for r in range(nr) for c in range(c0, c1 + 1) if (s := self.chunk_span((r, c))) is not None]
        if spans and self._shard is None:
            self.store.remote.plan(spans)
        for r in range(nr):
            r_lo, r_hi = r * rc, min((r + 1) * rc, rows)
            for c in range(c0, c1 + 1):
                c_lo = max(col_start, c * cc)
                c_hi = min(col_stop, (c + 1) * cc)
                chunk = self.read_chunk((r, c))
                out[r_lo:r_hi, c_lo - col_start : c_hi - col_start] = chunk[: r_hi - r_lo, c_lo - c * cc : c_hi - c * cc]
        return out


def _decompress_bounded(data: bytes, codec: str) -> bytes:
    if codec in ("gzip", "zlib"):
        wbits = zlib.MAX_WBITS | 32 if codec == "gzip" else zlib.MAX_WBITS
        decomp = zlib.decompressobj(wbits)
        out = decomp.decompress(data, _CHUNK_BYTES + 1)
        if len(out) > _CHUNK_BYTES:
            raise ReadError("too-large", "address_space", needed=len(out))
        tail = decomp.flush()
        if len(out) + len(tail) > _CHUNK_BYTES:
            raise ReadError("too-large", "address_space", needed=len(out) + len(tail))
        return out + tail
    if codec == "bz2":
        bdec = bz2.BZ2Decompressor()
        out = bdec.decompress(data, max_length=_CHUNK_BYTES + 1)
        if len(out) > _CHUNK_BYTES:
            raise ReadError("too-large", "address_space", needed=len(out))
        return out
    if codec == "lzma":
        ldec = lzma.LZMADecompressor()
        out = ldec.decompress(data, max_length=_CHUNK_BYTES + 1)
        if len(out) > _CHUNK_BYTES:
            raise ReadError("too-large", "address_space", needed=len(out))
        return out
    raise ReadError("unsupported", "compression")


def _decode_vlen_utf8(raw: bytes, shape: tuple[int, ...]) -> Array:
    count = math.prod(shape)
    if len(raw) < 4:
        raise ReadError("unsupported", "layout")
    stored = struct.unpack_from("<I", raw, 0)[0]
    if stored != count:
        raise ReadError("unsupported", "layout")
    items: list[str] = []
    pos = 4
    for _ in range(count):
        if pos + 4 > len(raw):
            raise ReadError("unsupported", "layout")
        length = struct.unpack_from("<I", raw, pos)[0]
        pos += 4
        if pos + length > len(raw):
            raise ReadError("unsupported", "layout")
        items.append(raw[pos : pos + length].decode("utf-8", "replace"))
        pos += length
    arr = np.empty(count, dtype="O")
    arr[:] = items
    return arr.reshape(shape)


def _decode_chunk(
    raw: bytes,
    shape: tuple[int, ...],
    dtype: np.dtype[Any],
    codecs: Sequence[dict[str, Any]],
    is_vlen_utf8: bool,
    order: str,
) -> Array:
    buf = raw
    for codec in reversed(codecs):
        name = str(codec.get("name") or codec.get("id") or "")
        if name in ("bytes", "vlen-utf8", ""):
            continue
        if name == "crc32c":
            if len(buf) < 4:
                raise ReadError("unsupported", "layout")
            buf = buf[:-4]
            continue
        if name in ("gzip", "zlib", "bz2", "lzma"):
            buf = _decompress_bounded(buf, name)
            continue
        raise ReadError("unsupported", "compression")

    if is_vlen_utf8:
        return _decode_vlen_utf8(buf, shape)
    expected = math.prod(shape) * dtype.itemsize
    if len(buf) != expected:
        raise ReadError("unsupported", "layout")
    return np.frombuffer(buf, dtype=dtype).reshape(shape, order="F" if order == "F" else "C").copy()


def _parse_fill(value: Any, dtype: np.dtype[Any]) -> Any:
    if value is None:
        return 0
    if isinstance(value, str):
        if value == "NaN":
            return np.nan
        if value == "Infinity":
            return np.inf
        if value == "-Infinity":
            return -np.inf
    try:
        return dtype.type(value)
    except (ValueError, TypeError):
        return 0


def _root_prefix(first_path: str) -> str:
    slash = first_path.rfind("/")
    return first_path[: slash + 1] if slash >= 0 else ""


class _ZarrDense:
    layout = "dense"

    def __init__(self, array: _ZarrArray) -> None:
        if array.ndim != 2 or array.dtype.kind not in "biuf":
            raise ReadError("unsupported", "layout")
        self._array = array

    def needed(self, rows: Array, places: Sequence[int]) -> float:
        stored = self._array.storage_bytes()
        if stored <= PART_BYTES:
            return float(stored)
        rc, cc = self._array.chunks
        total_chunks = max(1, math.ceil(self._array.shape[0] / rc) * math.ceil(self._array.shape[1] / cc))
        touched = len(np.unique(rows // rc)) * len({p // cc for p in places})
        return min(float(stored), touched * stored / total_chunks)

    def features(self, places: Sequence[int], rows: Array) -> Array:
        kept, back = np.unique(rows, return_inverse=True)
        found = np.zeros((len(places), len(kept)), dtype=self._array.dtype)
        rc, cc = self._array.chunks
        row_chunks = np.unique(kept // rc)
        col_chunks = sorted({p // cc for p in places})
        if self._array._shard is None:
            spans = [s for r in row_chunks.tolist() for c in col_chunks if (s := self._array.chunk_span((r, c))) is not None]
            total = sum(end - start for start, end in spans)
            if total > READ_BYTES:
                raise ReadError("too-large", "source_bytes", needed=total)
            if spans:
                self._array.store.remote.plan(spans)
        for r in row_chunks.tolist():
            r_lo, r_hi = r * rc, min((r + 1) * rc, self._array.shape[0])
            mine = slice(*np.searchsorted(kept, (r_lo, r_hi)))
            local_rows = kept[mine] - r_lo
            for c in col_chunks:
                c_lo = c * cc
                chunk = self._array.read_chunk((r, c))
                for found_of, at in zip(found, places, strict=True):
                    if c_lo <= at < c_lo + cc:
                        found_of[mine] = chunk[local_rows, at - c_lo]
        return in_order(found, back)


class _ZarrSparseByFeature:
    layout = "by_feature"

    def __init__(self, store: _ZarrFolder, base: str, cells: int, features: int) -> None:
        self._cells = cells
        self._indptr = store.array(f"{base}/indptr")
        self._indices = store.array(f"{base}/indices")
        self._data = store.array(f"{base}/data")
        if self._indptr.ndim != 1 or self._indptr.shape[0] != features + 1 or self._indices.ndim != 1 or self._data.ndim != 1:
            raise ReadError("unsupported", "layout")
        if self._data.dtype.kind not in "biuf":
            raise ReadError("unsupported", "layout")

    @cache  # noqa: B019
    def _starts(self) -> Array:
        return checked_starts(self._indptr.read_1d(), self._indices.shape[0])

    def needed(self, rows: Array, places: Sequence[int]) -> float:
        return 0.0

    def features(self, places: Sequence[int], rows: Array) -> Array:
        return np.stack([self._feature(at, rows) for at in places])

    def _feature(self, at: int, rows: Array) -> Array:
        starts = self._starts()
        first, end = int(starts[at]), int(starts[at + 1])
        cells = within(self._indices.read_1d(first, end), 0, self._cells - 1)
        numbers = self._data.read_1d(first, end)
        found = np.zeros(self._cells, dtype=numbers.dtype)
        np.add.at(found, cells, numbers)
        out: Array = found[rows]
        return out


class _ZarrSparseByCell:
    """Streams CSR chunks in bounded batches and lazily skips `data` chunks that have zero hits for requested features."""

    layout = "by_cell"

    def __init__(self, store: _ZarrFolder, base: str, cells: int, features: int) -> None:
        self._features = features
        self._indptr = store.array(f"{base}/indptr")
        self._indices = store.array(f"{base}/indices")
        self._data = store.array(f"{base}/data")
        if self._indptr.ndim != 1 or self._indptr.shape[0] != cells + 1 or self._indices.ndim != 1 or self._data.ndim != 1:
            raise ReadError("unsupported", "layout")
        if self._data.dtype.kind not in "biuf":
            raise ReadError("unsupported", "layout")
        self._unit = self._indices.chunks[0]

    @cache  # noqa: B019
    def _starts(self) -> Array:
        return checked_starts(self._indptr.read_1d(), self._indices.shape[0])

    def _units(self, starts: Array, ends: Array) -> Array:
        held = ends > starts
        total_chunks = math.ceil(max(1, self._indices.shape[0]) / self._unit)
        change = np.zeros(total_chunks + 1, dtype=np.int64)
        np.add.at(change, starts[held] // self._unit, 1)
        np.add.at(change, (ends[held] - 1) // self._unit + 1, -1)
        return np.flatnonzero(np.cumsum(change) > 0)

    def needed(self, rows: Array, places: Sequence[int]) -> float:
        stored = self._indices.storage_bytes() + self._data.storage_bytes()
        if stored <= PART_BYTES:
            return float(stored)
        starts = self._starts()
        units = self._units(starts[rows], starts[rows + 1])
        total_chunks = max(1, math.ceil(self._indices.shape[0] / self._unit))
        return len(units) * stored / total_chunks

    def features(self, places: Sequence[int], rows: Array) -> Array:
        kept, back = np.unique(rows, return_inverse=True)
        starts = self._starts()
        units = self._units(starts[kept], starts[kept + 1])
        length = int(starts[-1])
        found = np.zeros((len(places), len(kept)), dtype=self._data.dtype)
        wanted = set(places)
        same_chunking = self._data.chunks[0] == self._unit

        unit_list = units.tolist()
        for batch_at in range(0, len(unit_list), _STREAM_BATCH):
            batch = unit_list[batch_at : batch_at + _STREAM_BATCH]
            if self._indices._shard is None:
                idx_spans = [s for u in batch if (s := self._indices.chunk_span((u,))) is not None]
                if idx_spans:
                    self._indices.store.remote.plan(idx_spans)
            hit_chunks: list[tuple[int, int, int, Array]] = []
            for u in batch:
                lo = u * self._unit
                hi = min(length, lo + self._unit)
                chunk = within(self._indices.read_chunk((u,))[: hi - lo], 0, self._features - 1)
                if any(bool((chunk == at).any()) for at in wanted):
                    hit_chunks.append((u, lo, hi, chunk))
            if not hit_chunks:
                continue
            # Lazy `data` fetch: only chunks with hits for a requested feature are fetched.
            if same_chunking and self._data._shard is None:
                data_spans = [s for u, _, _, _ in hit_chunks if (s := self._data.chunk_span((u,))) is not None]
                if data_spans:
                    self._data.store.remote.plan(data_spans)
            for u, lo, hi, chunk in hit_chunks:
                numbers = self._data.read_chunk((u,))[: hi - lo] if same_chunking else self._data.read_1d(lo, hi)
                for found_of, at in zip(found, places, strict=True):
                    hits = np.flatnonzero(chunk == at)
                    if not len(hits):
                        continue
                    at_of, mine = places_in(kept, np.searchsorted(starts, hits + lo, side="right") - 1)
                    if mine.any():
                        np.add.at(found_of, at_of[mine], numbers[hits[mine]])
        return in_order(found, back)


def _text_of(store: _ZarrFolder, path: str) -> list[str]:
    if store.is_group(path):
        attrs = store.attrs(path)
        enc = attrs.get("encoding-type")
        if enc == "categorical":
            cats = _text_of(store, f"{path}/categories")
            codes = within(store.array(f"{path}/codes").read_1d(), -1, len(cats) - 1)
            return [cats[c] if c >= 0 else "" for c in codes.tolist()]
        if enc in ("nullable-integer", "nullable-floating", "nullable-boolean", "nullable-string-array"):
            vals = _text_of(store, f"{path}/values")
            mask = store.array(f"{path}/mask").read_1d().astype("?")
            return ["" if absent else val for val, absent in zip(vals, mask.tolist(), strict=True)]
        raise ReadError("unsupported", "layout")
    arr = store.array(path).read_1d()
    return [v.decode("utf-8", "replace") if isinstance(v, bytes) else str(v) for v in arr.tolist()]


def _column_kind(store: _ZarrFolder, path: str, count: int) -> ColumnKind | None:
    if store.is_group(path):
        enc = store.attrs(path).get("encoding-type")
        if enc == "categorical":
            if store.is_array(f"{path}/codes") and store.is_array(f"{path}/categories"):
                codes = store.array(f"{path}/codes")
                return "groups" if codes.ndim == 1 and codes.shape[0] == count else None
            return None
        if enc == "nullable-boolean":
            return "groups" if store.is_array(f"{path}/values") and store.array(f"{path}/values").shape == (count,) else None
        if enc in ("nullable-integer", "nullable-floating"):
            return "values" if store.is_array(f"{path}/values") and store.array(f"{path}/values").shape == (count,) else None
        if enc == "nullable-string-array":
            return "groups" if store.is_array(f"{path}/values") and store.array(f"{path}/values").shape == (count,) else None
        return None
    if not store.is_array(path):
        return None
    arr = store.array(path)
    if arr.ndim != 1 or arr.shape[0] != count:
        return None
    return "groups" if arr.is_vlen_utf8 or arr.dtype.kind in "bOSU" else "values"


def _load_column(store: _ZarrFolder, path: str) -> Groups | Array:
    if store.is_group(path):
        enc = store.attrs(path).get("encoding-type")
        if enc == "categorical":
            cats = _text_of(store, f"{path}/categories")
            codes = within(store.array(f"{path}/codes").read_1d(), -1, len(cats) - 1)
            return Groups(codes.astype("i4"), cats)
        if enc == "nullable-boolean":
            vals = store.array(f"{path}/values").read_1d().astype("i1")
            mask = store.array(f"{path}/mask").read_1d().astype("?")
            return Groups(np.where(mask, np.int8(-1), vals), ["False", "True"])
        if enc in ("nullable-integer", "nullable-floating"):
            vals = store.array(f"{path}/values").read_1d().astype("f8")
            mask = store.array(f"{path}/mask").read_1d().astype("?")
            return np.where(mask, np.nan, vals)
        if enc == "nullable-string-array":
            return grouped(_text_of(store, path))
        raise ReadError("unsupported", "layout")
    arr = store.array(path)
    values = arr.read_1d()
    if arr.dtype.kind == "b":
        return Groups(values.astype("i1"), ["False", "True"])
    if arr.is_vlen_utf8 or arr.dtype.kind in "OSU":
        return grouped([v.decode("utf-8", "replace") if isinstance(v, bytes) else str(v) for v in values.tolist()])
    return values


def _df_length(store: _ZarrFolder, df_path: str, index_col: str) -> int:
    idx_path = f"{df_path}/{index_col}"
    if store.is_array(idx_path):
        arr = store.array(idx_path)
        if arr.ndim != 1:
            raise ReadError("unsupported", "layout")
        return int(arr.shape[0])
    if store.is_group(idx_path) and store.is_array(f"{idx_path}/codes"):
        return int(store.array(f"{idx_path}/codes").shape[0])
    if store.is_group(idx_path) and store.is_array(f"{idx_path}/values"):
        return int(store.array(f"{idx_path}/values").shape[0])
    raise ReadError("unsupported", "layout")


def _matrix_at(store: _ZarrFolder, path: str, shape: tuple[int, int]) -> Matrix | None:
    if store.is_array(path):
        arr = store.array(path)
        if arr.shape != shape:
            raise ReadError("unsupported", "layout")
        return _ZarrDense(arr)
    if store.is_group(path):
        attrs = store.attrs(path)
        enc = attrs.get("encoding-type")
        stored_shape = attrs.get("shape")
        if not isinstance(stored_shape, list) or tuple(stored_shape) != shape:
            raise ReadError("unsupported", "layout")
        if enc == "csr_matrix":
            return _ZarrSparseByCell(store, path, shape[0], shape[1])
        if enc == "csc_matrix":
            return _ZarrSparseByFeature(store, path, shape[0], shape[1])
        raise ReadError("unsupported", "layout")
    return None


def _anndata_part(store: _ZarrFolder, base: str) -> Part:
    def p(rel: str) -> str:
        return f"{base}/{rel}" if base else rel

    obs_attrs = store.attrs(p("obs"))
    var_attrs = store.attrs(p("var"))
    obs_index = str(obs_attrs.get("_index", "_index"))
    var_index = str(var_attrs.get("_index", "_index"))
    cells = _df_length(store, p("obs"), obs_index)
    features = _df_length(store, p("var"), var_index)
    if features > _MOST_FEATURES:
        raise ReadError("too-large", "address_space", needed=features)

    # Primary matrix X, falling back to layers/* or raw/X when X is absent.
    matrix: Matrix | None = _matrix_at(store, p("X"), (cells, features))
    if matrix is None and store.is_group(p("layers")):
        for layer_name in store.children(p("layers")):
            matrix = _matrix_at(store, p(f"layers/{layer_name}"), (cells, features))
            if matrix is not None:
                break
    var_base = p("var")
    if matrix is None and store.is_group(p("raw")) and store.is_group(p("raw/var")):
        raw_var_attrs = store.attrs(p("raw/var"))
        raw_var_index = str(raw_var_attrs.get("_index", "_index"))
        raw_features = _df_length(store, p("raw/var"), raw_var_index)
        matrix = _matrix_at(store, p("raw/X"), (cells, raw_features))
        if matrix is not None:
            features, var_base, var_index, var_attrs = raw_features, p("raw/var"), raw_var_index, raw_var_attrs

    obs_order = obs_attrs.get("column-order")
    col_names = [str(c) for c in obs_order] if isinstance(obs_order, list) else store.children(p("obs"))
    columns: dict[str, Column] = {}
    for col in col_names:
        if col == obs_index:
            continue
        col_path = p(f"obs/{col}")
        columns[col] = Column(kind=partial(_column_kind, store, col_path, cells), load=partial(_load_column, store, col_path))

    maps: dict[str, Callable[[], Array]] = {}
    if store.is_group(p("obsm")):
        for map_name in store.children(p("obsm")):
            map_path = p(f"obsm/{map_name}")
            if store.is_array(map_path):
                arr = store.array(map_path)
                if arr.ndim == 2 and arr.shape[0] == cells and arr.shape[1] >= 2 and arr.dtype.kind in "biuf":
                    maps[map_name] = partial(arr.read_2d_cols, 0, 2)

    var_order = var_attrs.get("column-order")
    var_cols = [str(c) for c in var_order] if isinstance(var_order, list) else store.children(var_base)
    symbol_col = next((name for name in table.SYMBOLS if name in var_cols and name != var_index), None)
    id_cols = [name for name in table.IDS if name in var_cols and name != var_index]

    @cache
    def load_features() -> Names:
        idx = _text_of(store, f"{var_base}/{var_index}")
        syms = _text_of(store, f"{var_base}/{symbol_col}") if symbol_col is not None else None
        others = [_text_of(store, f"{var_base}/{col}") for col in id_cols]
        return table.names(idx, syms, others)

    return Part(
        count=cells,
        maps=maps,
        columns=columns,
        index=Index(obs_index, lambda: _text_of(store, p(f"obs/{obs_index}"))),
        features=load_features,
        feature_count=features,
        matrix=matrix,
    )


def _mudata_study(store: _ZarrFolder, base: str) -> Study:
    def p(rel: str) -> str:
        return f"{base}/{rel}" if base else rel

    mod_names = store.children(p("mod"))
    if not mod_names:
        raise ReadError("unsupported", "layout")
    parts: list[Part] = []
    for name in mod_names:
        part = _anndata_part(store, p(f"mod/{name}"))
        part.prefix = f"{name}:"
        parts.append(part)

    if store.is_group(p("obs")):
        obs_attrs = store.attrs(p("obs"))
        obs_index = str(obs_attrs.get("_index", "_index"))
        count = _df_length(store, p("obs"), obs_index)
        for part, name in zip(parts, mod_names, strict=True):
            obsmap_path = p(f"obsmap/{name}")
            if store.is_array(obsmap_path):
                part.where = within(store.array(obsmap_path).read_1d(), 0, part.count) - 1
            elif part.count != count:
                raise ReadError("unsupported", "layout")
        obs_order = obs_attrs.get("column-order")
        col_names = [str(c) for c in obs_order] if isinstance(obs_order, list) else store.children(p("obs"))
        columns = {
            col: Column(kind=partial(_column_kind, store, p(f"obs/{col}"), count), load=partial(_load_column, store, p(f"obs/{col}")))
            for col in col_names
            if col != obs_index
        }
        maps: dict[str, Callable[[], Array]] = {}
        if store.is_group(p("obsm")):
            for map_name in store.children(p("obsm")):
                map_path = p(f"obsm/{map_name}")
                if store.is_array(map_path):
                    arr = store.array(map_path)
                    if arr.ndim == 2 and arr.shape[0] == count and arr.shape[1] >= 2 and arr.dtype.kind in "biuf":
                        maps[map_name] = partial(arr.read_2d_cols, 0, 2)
        whole = Part(
            count=count,
            columns=columns,
            index=Index(obs_index, lambda: _text_of(store, p(f"obs/{obs_index}"))),
            maps=maps,
        )
        return Study("zarr-mudata", count, [*parts, whole])

    count = parts[0].count
    if any(part.count != count for part in parts):
        raise ReadError("unsupported", "layout")
    return Study("zarr-mudata", count, parts)


def opened(remote: Remote, folder: Sequence[tuple[str, Range]]) -> Study:
    """Open an AnnData, MuData, or SpatialData Zarr store from its folder ranges."""
    if not folder:
        raise ReadError("unsupported", "layout")
    store = _ZarrFolder(remote, folder)
    if not store.is_group(""):
        raise ReadError("unsupported", "layout")
    attrs = store.attrs("")
    encoding = attrs.get("encoding-type")
    if encoding == "mudata" or (store.is_group("mod") and store.children("mod")):
        return _mudata_study(store, "")
    if encoding == "anndata" or (store.is_group("obs") and store.is_group("var")):
        part = _anndata_part(store, "")
        return Study("zarr-anndata", part.count, [part])
    if "spatialdata_attrs" in attrs or store.is_group("tables"):
        for table_name in store.children("tables"):
            tpath = f"tables/{table_name}"
            if not store.is_group(tpath):
                continue
            tattrs = store.attrs(tpath)
            if tattrs.get("encoding-type") == "mudata":
                study = _mudata_study(store, tpath)
                return Study("zarr-spatialdata", study.cells, study.parts)
            if tattrs.get("encoding-type") == "anndata" or (store.is_group(f"{tpath}/obs") and store.is_group(f"{tpath}/var")):
                part = _anndata_part(store, tpath)
                return Study("zarr-spatialdata", part.count, [part])
    raise ReadError("unsupported", "layout")
