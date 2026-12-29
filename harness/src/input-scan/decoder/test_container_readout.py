from __future__ import annotations

import json

import pytest

from container_readout import (
    HDF5_MAGIC,
    clip,
    describe,
    hdf5_fields,
    join_names,
    main,
    pdf_fields,
    reader_for,
    render,
)


@pytest.mark.parametrize("name", ["matrix.h5", "cells.h5ad", "cells.loom", "legacy.hdf5", "LEGACY.H5"])
def test_reader_dispatch_by_extension(name):
    assert reader_for(name, b"") is hdf5_fields


@pytest.mark.parametrize("name", ["cells.h5mu", "cells.h5seurat", "map.cool", "map.mcool"])
def test_reader_dispatch_of_an_hdf5_file_that_starts_with_a_user_block(name):
    assert reader_for(name, b"MuData (") is hdf5_fields


def test_reader_dispatch_of_a_pdf():
    assert reader_for("protocol.pdf", b"%PDF-1.7") is pdf_fields
    assert reader_for("protocol", b"%PDF-1.7") is pdf_fields
    assert reader_for("paper.h5mu", b"%PDF-1.7") is pdf_fields


def test_reader_dispatch_by_magic():
    assert reader_for("opaque.bin", HDF5_MAGIC) is hdf5_fields


def test_reader_declines_what_the_host_reads():
    assert reader_for("counts.csv", b"gene,sample\n") is None
    assert reader_for("calls.vcf.gz", b"\x1f\x8b\x08\x00") is None
    assert reader_for("protocol.docx", b"PK\x03\x04") is None
    assert reader_for("table.parquet", b"PAR1") is None


def test_describe_declines_a_prefix_readable_file(tmp_path):
    path = tmp_path / "counts.csv"
    path.write_text("gene,sample\nTP53,4\n")
    assert describe(str(path)) == {"unavailable": "not a container this decoder reads"}


def test_describe_routes_a_truncated_hdf5_to_its_reader(tmp_path):
    path = tmp_path / "cells.h5ad"
    path.write_bytes(HDF5_MAGIC)
    assert "unavailable" in describe(str(path))


def test_hdf5_fields_reports_root_keys_and_shapes(tmp_path):
    h5py = pytest.importorskip("h5py")
    path = tmp_path / "cells.h5ad"
    with h5py.File(str(path), "w") as handle:
        handle.create_dataset("X", data=[[1.0, 2.0, 3.0], [4.0, 5.0, 6.0]])
        handle.create_dataset("obs", data=[1, 2])
    fields = hdf5_fields(str(path))
    assert fields["rootKeyCount"] == 2
    assert fields["rootKeys"] == "X, obs"
    assert fields["XShape"] == "2x3"
    assert fields["obsShape"] == "2"


def test_describe_reads_an_hdf5_file_that_starts_with_a_user_block(tmp_path):
    h5py = pytest.importorskip("h5py")
    path = tmp_path / "cells.h5mu"
    with h5py.File(str(path), "w", userblock_size=512) as handle:
        handle.create_group("mod")
    with open(path, "r+b") as handle:
        handle.write(b"MuData (")
    assert describe(str(path)) == {"rootKeys": "mod", "rootKeyCount": 1}


def test_hdf5_fields_on_a_file_that_is_not_hdf5(tmp_path):
    pytest.importorskip("h5py")
    path = tmp_path / "fake.h5"
    path.write_bytes(b"not an hdf5 container")
    assert "hdf5 read failed" in hdf5_fields(str(path))["unavailable"]


def test_pdf_fields_refuses_an_oversized_document(tmp_path, monkeypatch):
    path = tmp_path / "huge.pdf"
    path.write_bytes(b"%PDF-1.7\n")
    monkeypatch.setattr("container_readout.DOCUMENT_BYTE_CAP", 1)
    assert pdf_fields(str(path)) == {"unavailable": "document larger than the readout's byte cap"}


def test_render_puts_the_note_on_its_own_key(tmp_path):
    path = tmp_path / "notes.txt"
    path.write_text("plain text")
    record = json.loads(render(str(path)))
    assert record == {"path": str(path), "fields": {}, "unavailable": "not a container this decoder reads"}


def test_render_emits_fields_when_the_container_reads(tmp_path, monkeypatch):
    target = tmp_path / "cells.h5ad"
    target.write_bytes(HDF5_MAGIC)
    monkeypatch.setattr("container_readout.hdf5_fields", lambda path: {"rootKeyCount": 3})
    record = json.loads(render(str(target)))
    assert record == {"path": str(target), "fields": {"rootKeyCount": 3}}


def test_render_reports_a_missing_path_rather_than_raising(tmp_path):
    record = json.loads(render(str(tmp_path / "absent.h5ad")))
    assert record["fields"] == {}
    assert "FileNotFoundError" in record["unavailable"]


def test_render_reports_a_reader_that_raises_an_unexpected_exception(tmp_path, monkeypatch):
    def explode(path):
        raise RuntimeError("boom")

    target = tmp_path / "cells.h5ad"
    target.write_bytes(HDF5_MAGIC)
    monkeypatch.setattr("container_readout.hdf5_fields", explode)
    record = json.loads(render(str(target)))
    assert record["fields"] == {}
    assert "RuntimeError" in record["unavailable"]
    assert "boom" in record["unavailable"]


def test_main_continues_past_a_corrupt_container_mid_batch(tmp_path, capsys, monkeypatch):
    def fields_of(path):
        if path.endswith("broken.h5"):
            raise OSError("truncated superblock")
        return {"rootKeyCount": 1}

    monkeypatch.setattr("container_readout.hdf5_fields", fields_of)
    good, corrupt, other = (tmp_path / name for name in ("one.h5ad", "broken.h5", "three.loom"))
    for path in (good, corrupt, other):
        path.write_bytes(HDF5_MAGIC)

    assert main([str(good), str(corrupt), str(other)]) == 0

    records = [json.loads(line) for line in capsys.readouterr().out.strip().split("\n")]
    assert [record["path"] for record in records] == [str(good), str(corrupt), str(other)]
    assert records[0] == {"path": str(good), "fields": {"rootKeyCount": 1}}
    assert records[1]["fields"] == {}
    assert "truncated superblock" in records[1]["unavailable"]
    assert records[2] == {"path": str(other), "fields": {"rootKeyCount": 1}}


def test_main_returns_zero_when_every_path_fails(tmp_path, capsys):
    absent = [str(tmp_path / "a.h5"), str(tmp_path / "b.h5ad"), str(tmp_path / "c.loom")]
    assert main(absent) == 0
    lines = capsys.readouterr().out.strip().split("\n")
    assert [json.loads(line)["path"] for line in lines] == absent
    assert all("FileNotFoundError" in json.loads(line)["unavailable"] for line in lines)


def test_clip_collapses_whitespace_and_bounds_length():
    assert clip("  a\n\tb   c  ") == "a b c"
    assert clip("x" * 500) == "x" * 193 + "… (cut)"
    assert clip("x" * 200) == "x" * 200


def test_names_are_whole_and_a_cut_list_says_so():
    names = [f"layer_of_the_normalized_counts_{at}" for at in range(12)]
    joined = join_names(names)
    assert len(joined) <= 200
    assert joined.endswith("… (cut)")
    shown = [name.strip() for name in joined.removesuffix("… (cut)").split(",") if name.strip()]
    assert shown == names[: len(shown)]


def test_a_list_with_too_many_names_says_that_it_is_cut():
    names = [f"n{at}" for at in range(13)]
    assert join_names(names) == ", ".join(names[:12]) + "… (cut)"
    assert join_names(names[:12]) == ", ".join(names[:12])


def test_a_table_with_20000_columns_gives_the_first_names():
    names = [f"sample {at}" for at in range(20_000)]
    assert join_names(names) == ", ".join(names[:12]) + "… (cut)"


def test_a_name_with_spaces_is_whole_in_a_cut_list():
    names = [f"normalized counts of the sample {at}" for at in range(12)]
    joined = join_names(names)
    assert joined.endswith("… (cut)")
    assert joined.removesuffix("… (cut)").split(", ") == names[: joined.count(", ") + 1]


def test_a_text_with_no_space_near_the_limit_keeps_its_start():
    assert clip("a" * 300, 100) == "a" * 93 + "… (cut)"
