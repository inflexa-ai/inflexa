"""Broken and hostile files. Each gives an answer of the contract, and no file stops the reads of another one."""

import struct
import zlib
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any

import h5py
import numpy as np
import pytest

from tests.client import Reader
from tests.host import Host
from tests.study import CELLS

GOOD = "by_cell_gzip.h5ad"
READS: tuple[dict[str, Any], ...] = (
    {"kind": "facts"},
    {"kind": "map", "map": "X_umap"},
    {"kind": "column", "column": "cell_type"},
    {"kind": "feature", "feature": "CD3E", "part": 0},
    {"kind": "features", "text": "cd3"},
)


@pytest.fixture
def change(files: Path, request: pytest.FixtureRequest) -> Callable[[Callable[[h5py.File], None]], str]:
    """A copy of the good file with a change."""

    def changed(edit: Callable[[h5py.File], None]) -> str:
        name = f"{request.node.name}.h5ad"
        (files / name).write_bytes((files / GOOD).read_bytes())
        with h5py.File(files / name, "r+") as file:
            edit(file)
        return name

    return changed


Change = Callable[[Callable[[h5py.File], None]], str]


def replace(path: str, **dataset: object) -> Callable[[h5py.File], None]:
    def edit(file: h5py.File) -> None:
        del file[path]
        file.create_dataset(path, **dataset)

    return edit


@pytest.mark.parametrize("size", [0, 1, 512, 40_000])
def test_a_cut_file(reader: Reader, host: Host, files: Path, size: int) -> None:
    (files / "cut.h5ad").write_bytes((files / GOOD).read_bytes()[:size])
    assert reader.read(host.grant("cut.h5ad"), "facts").refusal == (422, "unsupported")


def test_a_file_that_is_not_hdf5_or_has_another_layout(reader: Reader, host: Host, files: Path) -> None:
    (files / "text.h5ad").write_text("cell,gene\n" * 1000)
    with h5py.File(files / "layout.h5ad", "w") as file:
        file["measurements/values"] = np.arange(12)
    for name in ("text.h5ad", "layout.h5ad"):
        assert reader.read(host.grant(name), "facts").refusal == (422, "unsupported")


def test_a_map_that_is_data_of_another_file(reader: Reader, host: Host, change: Change) -> None:
    name = change(replace("obsm/X_umap", shape=(CELLS, 2), dtype="i1", external=[("/etc/passwd", 0, h5py.h5f.UNLIMITED)]))
    assert reader.read(host.grant(name), "map", map="X_umap").refusal == (422, "unsupported")


def test_a_map_that_is_made_from_other_files(reader: Reader, host: Host, change: Change) -> None:
    def edit(file: h5py.File) -> None:
        del file["obsm/X_umap"]
        layout = h5py.VirtualLayout(shape=(CELLS, 2), dtype="f4")
        layout[:] = h5py.VirtualSource("/app/other.h5", "x", shape=(CELLS, 2))
        file["obsm"].create_virtual_dataset("X_umap", layout)

    assert reader.read(host.grant(change(edit)), "map", map="X_umap").refusal == (422, "unsupported")


def test_links_out_of_the_file_and_in_a_circle(reader: Reader, host: Host, change: Change) -> None:
    def edit(file: h5py.File) -> None:
        file["obs/outside"] = h5py.ExternalLink("/etc/passwd", "/")
        file["obs/circle"] = h5py.SoftLink("/obs/circle")

    grant = host.grant(change(edit))
    # HDF5 opens the other file through the same file object, thus the link leads to the root of this file, which is no column.
    assert reader.read(grant, "column", column="outside").refusal == (404, "not_found")
    assert reader.read(grant, "column", column="circle").refusal == (422, "unsupported")
    assert reader.read(grant, "column", column="cell_type").status == 200


def test_a_small_file_that_declares_a_huge_map(reader: Reader, host: Host, files: Path) -> None:
    count = 10_000_000_000
    with h5py.File(files / "huge.h5ad", "w") as file:
        for table in ("obs", "var"):
            file.create_group(table).attrs["_index"] = "names"
            file[table].create_dataset("names", shape=(count,), dtype="S1", chunks=(1000,), compression="gzip")
        file.create_dataset("obsm/X_umap", shape=(count, 2), dtype="f4", chunks=(1000, 2), compression="gzip")
        file["obs"].create_dataset("one_chunk", shape=(count,), dtype="i1", chunks=(4_000_000_000,), compression="gzip")
    grant, at = host.grant("huge.h5ad"), reader.next_line()
    assert (files / "huge.h5ad").stat().st_size < 20_000
    assert reader.read(grant, "facts").json["cells"] == count
    assert reader.read(grant, "map", map="X_umap").refusal == (422, "too-large")
    assert reader.read(grant, "column", column="one_chunk").refusal == (422, "too-large")
    assert reader.read(grant, "features", text="a").refusal == (422, "too-large")
    assert all(reader.line(at + i)["storage_bytes"] < 1 << 20 for i in range(4))


@pytest.mark.parametrize(("count", "opens"), [((1 << 63) - 1, True), (1 << 63, False), ((1 << 64) - 2, False)])
def test_the_largest_declared_counts_of_cells(reader: Reader, host: Host, files: Path, count: int, opens: bool) -> None:
    """HDF5 makes and opens no array with 2^63 entries, thus the test changes the bytes of a smaller count."""
    mark = (1 << 62) - 12345
    with h5py.File(files / "count.h5ad", "w") as file:
        for table, size in (("obs", mark), ("var", 1)):
            file.create_group(table).attrs["_index"] = "names"
            h5py.h5d.create(file[table].id, b"names", h5py.h5t.NATIVE_INT8, h5py.h5s.create_simple((size,)))
    data = (files / "count.h5ad").read_bytes()
    assert struct.pack("<Q", mark) in data
    (files / "count.h5ad").write_bytes(data.replace(struct.pack("<Q", mark), struct.pack("<Q", count)))
    answer = reader.read(host.grant("count.h5ad"), "facts")
    if opens:
        assert (answer.json["cells"], answer.json["shown"]) == (count, 500_000)
    else:
        assert answer.refusal == (422, "unsupported")


def test_a_group_with_codes_and_a_mask(reader: Reader, host: Host, change: Change) -> None:
    def edit(file: h5py.File) -> None:
        file["obs/both/codes"], file["obs/both/values"], file["obs/both/mask"] = (
            np.zeros(CELLS, "i1"),
            np.arange(CELLS),
            np.zeros(CELLS, bool),
        )

    grant = host.grant(change(edit))
    assert {"name": "both", "kind": "values"} in reader.read(grant, "facts").json["columns"]
    np.testing.assert_array_equal(reader.read(grant, "column", column="both").arrays["values"], np.arange(CELLS))


def test_a_loop_in_the_index_of_the_chunks(reader: Reader, host: Host, files: Path, change: Change) -> None:
    name = change(replace("obsm/X_umap", data=np.zeros((CELLS, 2), "f4"), chunks=(1, 2), compression="gzip"))
    data = bytearray((files / name).read_bytes())
    places = [at for at in range(0, len(data) - 8, 8) if data[at : at + 5] == b"TREE\x01"]
    [root] = [at for at in places if data[at + 5] > 0][:1]
    # Each child of the root is the root.
    key = 8 + 3 * 8
    for child in range(struct.unpack_from("<H", data, root + 6)[0]):
        struct.pack_into("<Q", data, root + 24 + key + child * (key + 8), root)
    (files / name).write_bytes(data)
    assert reader.read(host.grant(name), "map", map="X_umap").refusal in [(422, "unsupported"), (422, "too-large")]


def test_a_very_deep_tree(reader: Reader, host: Host, change: Change) -> None:
    def edit(file: h5py.File) -> None:
        group = file["obs"]
        for _ in range(2000):
            group = group.create_group("a")

    grant = host.grant(change(edit))
    assert "a" not in [column["name"] for column in reader.read(grant, "facts").json["columns"]]
    assert reader.read(grant, "column", column="a").refusal == (404, "not_found")


@pytest.mark.parametrize(
    ("edit", "asked"),
    [
        (replace("obs/cell_type/codes", data=np.full(CELLS, 99, "i1")), READS[2]),
        (replace("X/indptr", data=np.arange(CELLS + 1)[::-1] * 1_000_000), READS[3]),
        (replace("X/indptr", data=np.full(CELLS + 1, 1 << 62)), READS[3]),
    ],
)
def test_numbers_that_point_outside(
    reader: Reader, host: Host, change: Change, edit: Callable[[h5py.File], None], asked: dict[str, Any]
) -> None:
    assert reader.read(host.grant(change(edit)), **asked).refusal == (422, "unsupported")
    assert reader.read(host.grant(GOOD), **asked).status == 200


@pytest.mark.parametrize("place", [-1, CELLS])
def test_a_cell_that_the_matrix_by_gene_does_not_have(reader: Reader, host: Host, files: Path, place: int) -> None:
    (files / "outside.h5ad").write_bytes((files / "by_gene.h5ad").read_bytes())
    with h5py.File(files / "outside.h5ad", "r+") as file:
        file["X/indices"][0] = place
    assert reader.read(host.grant("outside.h5ad"), **READS[3]).refusal == (422, "unsupported")


def test_a_feature_with_no_symbol_in_categories(reader: Reader, host: Host, change: Change) -> None:
    def edit(file: h5py.File) -> None:
        del file["var/gene_symbol"]
        file["var/gene_symbol/codes"], file["var/gene_symbol/categories"] = np.full(60, -1), ["one", "two"]

    assert reader.read(host.grant(change(edit)), "features", text="o").json == {"names": []}


def test_a_mask_around_a_group_is_no_column(reader: Reader, host: Host, change: Change) -> None:
    def edit(file: h5py.File) -> None:
        file["obs/nested/values/codes"], file["obs/nested/values/categories"] = np.zeros(CELLS, "i1"), ["a"]
        file["obs/nested/mask"] = np.zeros(CELLS, bool)

    grant = host.grant(change(edit))
    assert "nested" not in [column["name"] for column in reader.read(grant, "facts").json["columns"]]
    assert reader.read(grant, "column", column="nested").refusal == (404, "not_found")


def test_a_gene_of_a_matrix_that_is_too_large(reader: Reader, host: Host, change: Change) -> None:
    """The file declares 4.8 GB of numbers, and holds no byte of them."""
    count = 600_000_000

    def edit(file: h5py.File) -> None:
        settings = h5py.h5p.create(h5py.h5p.DATASET_CREATE)
        settings.set_alloc_time(h5py.h5d.ALLOC_TIME_EARLY)
        settings.set_fill_time(h5py.h5d.FILL_TIME_NEVER)
        for name, kind in ((b"indices", h5py.h5t.NATIVE_INT32), (b"data", h5py.h5t.NATIVE_FLOAT)):
            del file["X"][name.decode()]
            h5py.h5d.create(file["X"].id, name, kind, h5py.h5s.create_simple((count,)), settings)
        replace("X/indptr", data=np.linspace(0, count, CELLS + 1).astype("i8"))(file)

    grant, at = host.grant(change(edit)), reader.next_line()
    assert reader.read(grant, "facts").json["featureParts"] == 0
    assert reader.read(grant, "map", map="X_umap").status == 200
    assert reader.read(grant, "column", column="cell_type").status == 200
    assert reader.read(grant, **READS[3]).refusal == (422, "too-large")
    line = reader.line(at + 3)
    assert (line["result"], line["reason"], line["layout"]) == ("too-large", "source_bytes", "by_cell")
    assert 4_700_000_000 < line["needed_bytes"] < 4_900_000_000
    assert line["storage_bytes"] < 1 << 20


def test_a_compression_that_the_reader_does_not_have(reader: Reader, host: Host, change: Change) -> None:
    def edit(file: h5py.File) -> None:
        del file["obs/quality"]
        settings = h5py.h5p.create(h5py.h5p.DATASET_CREATE)
        settings.set_chunk((CELLS,))
        settings.set_filter(32015, h5py.h5z.FLAG_OPTIONAL, ())
        space = h5py.h5s.create_simple((CELLS,))
        h5py.h5d.create(file["obs"].id, b"quality", h5py.h5t.NATIVE_DOUBLE, space, settings)

    at = reader.next_line()
    assert reader.read(host.grant(change(edit)), "column", column="quality").refusal == (422, "unsupported")
    assert reader.line(at)["reason"] == "compression"


def test_an_answer_above_the_bound(reader: Reader, host: Host, change: Change) -> None:
    name = change(replace("obs/cell_type/categories", data=["x" * 2_000_000] * 3, dtype=h5py.string_dtype()))
    at = reader.next_line()
    assert reader.read(host.grant(name), "column", column="cell_type").refusal == (422, "too-large")
    assert reader.line(at)["reason"] == "answer_size"


def field_with(name: str, value: int) -> Callable[[h5py.File], None]:
    def edit(file: h5py.File) -> None:
        records = file["obs"][()]
        records[name][CELLS // 2] = value
        file["obs"][...] = records

    return edit


@pytest.mark.parametrize("name", ["records.h5ad", "records_by_gene.h5ad"])
@pytest.mark.parametrize(
    ("edit", "asked"),
    [
        (field_with("cell_type", 3), READS[2]),
        (field_with("cell_type", -2), READS[2]),
        (replace("obs", data=np.zeros((CELLS, 1), [("index", "S4"), ("cell_type", "i1")])), READS[0]),
        (replace("obs", data=np.zeros(CELLS, "i1")), READS[0]),
        (replace("var", data=np.zeros(3, [("index", "S4")])), READS[0]),
        (lambda file: file["X"].attrs.update({"h5sparse_shape": [60, CELLS]}), READS[0]),
        (lambda file: file["X"].attrs.update({"h5sparse_shape": [CELLS + 0.5, 60]}), READS[0]),
        (lambda file: file["X"].attrs.update({"h5sparse_format": "coo"}), READS[0]),
        (lambda file: file["X"].attrs.update({"encoding-type": "coo_matrix", "shape": [CELLS, 60]}), READS[0]),
    ],
)
def test_wrong_records(
    reader: Reader, host: Host, files: Path, name: str, edit: Callable[[h5py.File], None], asked: dict[str, Any]
) -> None:
    assert reader.read(host.grant(name), **asked).status == 200
    (files / "wrong.h5ad").write_bytes((files / name).read_bytes())
    with h5py.File(files / "wrong.h5ad", "r+") as file:
        edit(file)
    assert reader.read(host.grant("wrong.h5ad"), **asked).refusal == (422, "unsupported")


def test_records_that_declare_a_huge_size(reader: Reader, host: Host, files: Path) -> None:
    count = 1_000_000
    with h5py.File(files / "wide.h5ad", "w") as file:
        kinds = [("index", "S4"), ("n", "f8"), ("X_umap", "f4", (2,)), ("X_wide", "f4", (1_000,))]
        for table in ("obs", "var", "obsm"):
            file.create_dataset(table, shape=(count,), dtype=np.dtype(kinds), chunks=(1000,), compression="gzip")
    grant, at = host.grant("wide.h5ad"), reader.next_line()
    assert reader.read(grant, "facts").json["cells"] == count
    assert reader.read(grant, "map", map="X_wide").refusal == (422, "too-large")
    assert reader.read(grant, "map", map="X_umap").status == 200
    assert reader.line(at + 1)["storage_bytes"] < 1 << 20


def test_a_chunk_of_records_above_the_bound(reader: Reader, host: Host, files: Path) -> None:
    """600 MB of zeros in one small chunk. A read of one narrow field needs all of it."""
    count, kinds = 150_000, np.dtype([("index", "S4"), ("n", "i4"), ("wide", "S4000")])
    with h5py.File(files / "chunk.h5ad", "w") as file:
        file.create_dataset("obs", shape=(count,), dtype=kinds, chunks=(count,), compression="gzip")[:1] = np.zeros(1, kinds)
        file["var"] = np.zeros(2, [("index", "S4")])
    grant, at = host.grant("chunk.h5ad"), reader.next_line()
    assert reader.read(grant, "column", column="n").refusal == (422, "too-large")
    assert reader.line(at)["storage_bytes"] < 1 << 20


MATRICES = ["dense", "csr_matrix", "csc_matrix"]


def in_chunks(path: Path, layout: str, count: int, *, chunks: int = 1, shuffle: bool = False) -> None:
    """A matrix of 1,000 cells with these numbers, each of them 1, and each array in a few chunks. Each cell has the first 1,000 genes
    again and again, or each gene has each cell."""
    cells, genes = 1_000, count // 1_000
    with h5py.File(path, "w") as file:
        for name, size in (("obs", cells), ("var", genes)):
            file[name] = np.array([(b"%d" % at, at) for at in range(size)], [("index", "S9"), ("n", "i4")])
        file["obsm/X_umap"] = np.zeros((cells, 2), "f4")
        shape: tuple[int, ...] = (count,)
        ones, places = np.ones(1_000, "f4").tobytes(), np.arange(1_000, dtype="i4").tobytes()
        if layout == "dense":
            shape, arrays = (cells, genes), {"X": ones}
        else:
            file.create_group("X").attrs.update({"encoding-type": layout, "shape": [cells, genes]})
            file["X/indptr"] = np.linspace(0, count, (cells if layout == "csr_matrix" else genes) + 1).astype("i8")
            arrays = {"X/data": ones, "X/indices": places}
        for name, block in arrays.items():
            chunk = (shape[0] // chunks, *shape[1:])
            data = file.create_dataset(
                name, shape=shape, dtype="i4" if block is places else "f4", chunks=chunk, compression="gzip", shuffle=shuffle
            )
            pack, times = zlib.compressobj(1), count // chunks // 1_000
            # A shuffle puts the first byte of each number of the chunk before the second bytes.
            planes = [block[plane::4] for plane in range(4)] if shuffle else [block]
            packed = b"".join(
                [pack.compress(plane * min(100, times - at)) for plane in planes for at in range(0, times, 100)] + [pack.flush()]
            )
            for at in range(chunks):
                data.id.write_direct_chunk((at * chunk[0], *(0 for _ in shape[1:])), packed)


@pytest.mark.parametrize("layout", MATRICES)
def test_a_matrix_with_a_chunk_above_the_bound(reader: Reader, host: Host, files: Path, layout: str) -> None:
    in_chunks(files / "matrix.h5ad", layout, 175_000_000)
    grant, at = host.grant("matrix.h5ad"), reader.next_line()
    facts = reader.read(grant, "facts").json
    assert (facts["cells"], facts["featureParts"]) == (1_000, 0)
    assert reader.read(grant, "feature", feature="7", part=0).refusal == (422, "too-large")
    assert reader.read(grant, "map", map="X_umap").status == 200
    np.testing.assert_array_equal(reader.read(grant, "column", column="n").arrays["values"], np.arange(1_000))
    line = reader.line(at + 1)
    assert (line["reason"], line["needed_bytes"]) == ("address_space", 700_000_000)


@pytest.mark.parametrize(
    ("layout", "count", "options", "opens"),
    [
        ("dense", 78_000_000, {}, True),
        ("dense", 90_000_000, {"shuffle": True}, False),
        ("csc_matrix", 60_000_000, {}, True),
        ("csc_matrix", 48_000_000, {"shuffle": True}, True),
        ("csc_matrix", 90_000_000, {"shuffle": True}, False),
        ("csr_matrix", 47_000_000, {}, True),
        ("csr_matrix", 78_000_000, {}, False),
        # Together these chunks need more memory than the read has.
        ("csr_matrix", 160_000_000, {"chunks": 8}, True),
    ],
)
def test_the_facts_promise_only_a_gene_that_fits(
    reader: Reader, host: Host, files: Path, layout: str, count: int, options: dict[str, Any], opens: bool
) -> None:
    in_chunks(files / "chunk.h5ad", layout, count, **options)
    grant = host.grant("chunk.h5ad")
    assert (reader.read(grant, "facts").json["featureParts"] > 0) == opens
    if opens:
        # By cell, each cell has the gene many times, and the reader adds them.
        expected = count // 1_000_000 if layout == "csr_matrix" else 1
        np.testing.assert_array_equal(reader.feature(grant, "7"), np.full(1_000, expected))
        return
    at = reader.next_line()
    assert reader.read(grant, "feature", feature="7", part=0).refusal == (422, "too-large")
    if not options:
        # The packed chunks have most of the bytes of this file.
        assert reader.line(at)["storage_bytes"] < (files / "chunk.h5ad").stat().st_size / 4


def test_a_large_chunk_that_is_not_in_the_file(reader: Reader, host: Host, files: Path) -> None:
    with h5py.File(files / "empty.h5ad", "w") as file:
        file["obs"], file["var"] = np.zeros(1_000, [("index", "S4")]), np.array([(b"g",)] * 175_000, [("index", "S1")])
        file.create_dataset("X", shape=(1_000, 175_000), dtype="f4", chunks=(1_000, 175_000), compression="gzip", fillvalue=2)
    np.testing.assert_array_equal(reader.feature(host.grant("empty.h5ad"), "g"), np.full(1_000, 2))


@pytest.mark.parametrize(("layout", "chunk"), [("csc_matrix", 175_000_000), ("csr_matrix", 90_000_000)])
def test_large_sparse_chunks_that_are_not_in_the_file(reader: Reader, host: Host, files: Path, layout: str, chunk: int) -> None:
    in_chunks(files / "fill.h5ad", layout, 1_000_000)
    with h5py.File(files / "fill.h5ad", "r+") as file:
        for name in ("X/data", "X/indices"):
            del file[name]
            file.create_dataset(name, shape=(1_000_000,), maxshape=(None,), dtype="i4", chunks=(chunk,), compression="gzip", shuffle=True)
    np.testing.assert_array_equal(reader.feature(host.grant("fill.h5ad"), "7"), np.zeros(1_000))


def test_one_text_that_is_in_another_file(reader: Reader, host: Host, files: Path) -> None:
    (files / "text.h5ad").write_bytes((files / "records.h5ad").read_bytes())
    with h5py.File(files / "text.h5ad", "r+") as file:
        del file["uns/cell_type_categories"]
        settings, kind = h5py.h5p.create(h5py.h5p.DATASET_CREATE), h5py.h5t.C_S1.copy()
        settings.set_external(b"/etc/passwd", 0, 64)
        kind.set_size(64)
        h5py.h5d.create(file["uns"].id, b"cell_type_categories", kind, h5py.h5s.create(h5py.h5s.SCALAR), settings)
    grant, at = host.grant("text.h5ad"), reader.next_line()
    assert reader.read(grant, "column", column="cell_type").refusal == (422, "unsupported")
    assert reader.line(at)["reason"] == "outside_file"


def test_arrays_and_references_are_no_text(reader: Reader, host: Host, change: Change) -> None:
    def edit(file: h5py.File) -> None:
        file.create_dataset("obs/lists", shape=(CELLS,), dtype=h5py.vlen_dtype("i4"))[0] = [1, 2]
        file.create_dataset("obs/links", shape=(CELLS,), dtype=h5py.ref_dtype)[0] = file["X"].ref

    grant = host.grant(change(edit))
    assert not {"lists", "links"} & {column["name"] for column in reader.read(grant, "facts").json["columns"]}
    assert reader.read(grant, "column", column="lists").refusal == (404, "not_found")


@pytest.mark.parametrize("good", [GOOD, "records_by_gene.h5ad"])
def test_random_changes_of_a_good_file(reader: Reader, host: Host, files: Path, good: str) -> None:
    data = (files / good).read_bytes()
    known = {(200, None), (422, "unsupported"), (422, "too-large"), (404, "not_found"), (400, "bad_request")}

    def broken(seed: int) -> tuple[int, str | None]:
        random = np.random.default_rng(seed)
        changed = np.frombuffer(data, "u1").copy()
        places = random.integers(0, len(changed), 2 ** (seed % 9))
        changed[places] = random.integers(0, 256, len(places))
        name = f"random{seed}.h5ad"
        (files / name).write_bytes(changed.tobytes())
        return reader.read(host.grant(name), **READS[seed % 5]).refusal

    with ThreadPoolExecutor(4) as pool:
        answers = [pool.submit(broken, seed) for seed in range(200)]
        for _ in range(20):
            assert reader.read(host.grant(GOOD), "facts").json["cells"] == CELLS
        seen = [answer.result() for answer in answers]
    assert set(seen) <= known
    assert {(200, None), (422, "unsupported")} <= set(seen)
