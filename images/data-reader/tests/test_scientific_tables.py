"""Named tables from the synthetic demo files, through the reader service."""

import gzip
import json
from pathlib import Path
from shutil import copyfile

import pytest

from data_reader.scientific_tables import BIOM_ROWS, FASTQ_BYTES, FASTQ_READS, GMT_ROWS, SCIENCE_TABLE_BYTES
from tests.client import Answer, Reader
from tests.host import Host

DEMO = Path(__file__).parent / "scientific"


def put(host: Host, name: str, data: bytes) -> str:
    (host.folder / name).write_bytes(data)
    return host.grant(name)


def rows(reader: Reader, grant: str, table: str, columns: list[int], first: int = 0, count: int = 100) -> Answer:
    return reader.read(grant, "rows", table=table, columns=columns, **{"from": first, "count": count})


def test_gmt_demo(reader: Reader, host: Host) -> None:
    name = "gene_sets.gmt"
    copyfile(DEMO / name, host.folder / name)
    grant = host.grant(name)
    assert reader.read(grant, "facts").json == {
        "viewer": "table",
        "tables": [{"name": "Sets", "rows": 27, "columns": [{"name": "set", "kind": "text"}, {"name": "gene", "kind": "text"}]}],
    }
    reader.logged(format="gmt", result="ok")
    assert rows(reader, grant, "Sets", [1, 0], first=9, count=2).json == {
        "from": 9,
        "count": 2,
        "columns": [["SMG110", "SMG001"], ["TREATED_UP", "TYPE_MARKERS"]],
    }
    groups = reader.read(grant, "aggregate", table="Sets", by="set", measures=[], filters=[], part=0).json["groups"]
    assert {group["name"]: group["count"] for group in groups} == {"TREATED_UP": 10, "TYPE_MARKERS": 14, "SMALL": 3}


def test_gmt_deduplicates_memberships(reader: Reader, host: Host) -> None:
    grant = put(host, "duplicate.gmt", b"Set\tdescription\tGene\tGene\nSet\tdescription\tGene\n")
    assert rows(reader, grant, "Sets", [0, 1]).json["columns"] == [["Set"], ["Gene"]]
    assert rows(reader, grant, "Sets", [0, 1], first=1).json == {"from": 1, "count": 0, "columns": [[], []]}
    assert rows(reader, grant, "Sets", [2]).refusal == (404, "not_found")


def test_gmt_ignores_empty_gene_fields(reader: Reader, host: Host) -> None:
    grant = put(host, "padded.gmt", b"Set\tdescription\tGene1\t\tGene2\t\n")
    assert rows(reader, grant, "Sets", [0, 1]).json["columns"] == [["Set", "Set"], ["Gene1", "Gene2"]]


def test_gmt_groups_literal_identifiers(reader: Reader, host: Host) -> None:
    grant = put(host, "identifiers.gmt", b"NA\tdescription\tNA\tG1\nB\tdescription\tNA\n")
    groups = reader.read(grant, "aggregate", table="Sets", by="set", measures=[], filters=[], part=0).json["groups"]
    assert {group["name"]: group["count"] for group in groups} == {"NA": 2, "B": 1}
    groups = reader.read(grant, "aggregate", table="Sets", by="gene", measures=[], filters=[], part=0).json["groups"]
    assert {group["name"]: group["count"] for group in groups} == {"NA": 2, "G1": 1}


def test_gmt_limits_distinct_memberships(reader: Reader, host: Host) -> None:
    grant = put(host, "repeated.gmt", b"Set\tdescription" + b"\tGene" * (GMT_ROWS + 1) + b"\n")
    answer = rows(reader, grant, "Sets", [0, 1])
    assert answer.status == 200
    assert answer.json["columns"] == [["Set"], ["Gene"]]


def test_biom_demo(reader: Reader, host: Host) -> None:
    name = "abundance.biom"
    copyfile(DEMO / name, host.folder / name)
    grant = host.grant(name)
    answer = reader.read(grant, "facts").json
    reader.logged(format="biom", result="ok")
    assert answer["tables"] == [
        {
            "name": "Abundance",
            "rows": 48,
            "columns": [{"name": "taxon", "kind": "text"}, {"name": "sample", "kind": "text"}, {"name": "count", "kind": "number"}],
        },
        {"name": "Taxa", "rows": 8, "columns": [{"name": "taxon", "kind": "text"}]},
        {"name": "Samples", "rows": 6, "columns": [{"name": "sample", "kind": "text"}]},
    ]
    assert rows(reader, grant, "Abundance", [0, 1, 2], count=2).json["columns"] == [["Taxon_A", "Taxon_A"], ["S01", "S02"], [50, 29]]
    assert rows(reader, grant, "Taxa", [0], count=1).json["columns"] == [["Taxon_A"]]
    assert rows(reader, grant, "Samples", [0], count=1).json["columns"] == [["S01"]]
    groups = reader.read(grant, "aggregate", table="Abundance", by="sample", measures=["count"], filters=[], part=0).json["groups"]
    assert next(group for group in groups if group["name"] == "S01")["measures"][0]["sum"] == 189


def test_dense_biom_keeps_ids_with_zero_counts(reader: Reader, host: Host) -> None:
    data = {"matrix_type": "dense", "shape": [1, 2], "rows": [{"id": "T1"}], "columns": [{"id": "S1"}, {"id": "NA"}], "data": [[0, 2.5]]}
    grant = put(host, "dense.biom", json.dumps(data).encode())
    assert rows(reader, grant, "Abundance", [0, 1, 2]).json["columns"] == [["T1"], ["NA"], [2.5]]
    assert rows(reader, grant, "Samples", [0]).json["columns"] == [["S1", "NA"]]
    groups = reader.read(grant, "aggregate", table="Abundance", by="sample", measures=["count"], filters=[], part=0).json["groups"]
    assert groups[0]["name"] == "NA"


@pytest.mark.parametrize(
    "changes",
    [
        {"data": [[0, 0, -1]]},
        {"data": [[0, 0, float("inf")]]},
        {"data": [[0, 0, 1], [0, 0, 2]]},
        {"shape": [2, 1], "rows": [{"id": "T"}, {"id": "T"}]},
    ],
)
def test_biom_requires_a_valid_matrix(reader: Reader, host: Host, changes: dict[str, object]) -> None:
    data = {"matrix_type": "sparse", "shape": [1, 1], "rows": [{"id": "T"}], "columns": [{"id": "S"}], "data": [[0, 0, 1]], **changes}
    assert reader.read(put(host, "invalid.biom", json.dumps(data).encode()), "facts").refusal == (422, "unsupported")


def test_biom_requires_utf8_ids(reader: Reader, host: Host) -> None:
    data = {"matrix_type": "sparse", "shape": [1, 1], "rows": [{"id": "\ud800"}], "columns": [{"id": "S"}], "data": [[0, 0, 1]]}
    assert reader.read(put(host, "invalid-id.biom", json.dumps(data).encode()), "facts").refusal == (422, "unsupported")


@pytest.mark.parametrize("layout", ["dense", "sparse"])
def test_biom_matrix_limit(reader: Reader, host: Host, layout: str) -> None:
    width = 500
    height = BIOM_ROWS // width + 1
    entries = [[1] * width] * height if layout == "dense" else [[*divmod(at, width), 1] for at in range(BIOM_ROWS + 1)]
    data = {
        "matrix_type": layout,
        "shape": [height, width],
        "rows": [{"id": str(at)} for at in range(height)],
        "columns": [{"id": str(at)} for at in range(width)],
        "data": entries,
    }
    assert reader.read(put(host, "large-matrix.biom", json.dumps(data).encode()), "facts").refusal == (422, "too-large")


def test_fastq_demo(reader: Reader, host: Host) -> None:
    name = "reads.fastq.gz"
    copyfile(DEMO / name, host.folder / name)
    grant = host.grant(name)
    facts = reader.read(grant, "facts").json
    reader.logged(format="fastq", result="ok")
    assert facts["readSample"] == {"count": 400, "truncated": False}
    assert [(table["name"], table["columns"]) for table in facts["tables"]] == [
        (
            "Quality by position",
            [
                {"name": "position", "kind": "integer"},
                {"name": "reads", "kind": "integer"},
                {"name": "mean", "kind": "number"},
                {"name": "q1", "kind": "number"},
                {"name": "median", "kind": "number"},
                {"name": "q3", "kind": "number"},
            ],
        ),
        ("Read length", [{"name": "length", "kind": "integer"}, {"name": "reads", "kind": "integer"}]),
        ("GC", [{"name": "gc_percent", "kind": "integer"}, {"name": "reads", "kind": "integer"}]),
        ("Duplicates", [{"name": "copies", "kind": "integer"}, {"name": "sequences", "kind": "integer"}]),
    ]
    assert rows(reader, grant, "Quality by position", list(range(6)), count=1).json["columns"] == [[1], [400], [36.7], [36], [37], [38]]
    assert rows(reader, grant, "Read length", [0, 1]).json["columns"] == [[75], [400]]
    assert sum(rows(reader, grant, "GC", [1], count=101).json["columns"][0]) == 400
    assert rows(reader, grant, "Duplicates", [0, 1]).json["columns"] == [[1, 2, 3], [387, 5, 1]]


def test_fastq_with_no_called_bases_and_variable_lengths(reader: Reader, host: Host) -> None:
    grant = put(host, "short.fq", b"@a\r\nNn\r\n+\r\n!I\r\n@b\r\nG\r\n+\r\n!")
    assert rows(reader, grant, "Quality by position", [0, 1, 2]).json["columns"] == [[1, 2], [2, 1], [0, 40]]
    assert rows(reader, grant, "Read length", [0, 1]).json["columns"] == [[1, 2], [1, 1]]
    assert rows(reader, grant, "GC", [0, 1]).json["columns"] == [[100], [1]]


def test_fastq_counts_empty_reads(reader: Reader, host: Host) -> None:
    grant = put(host, "trimmed.fastq", b"@a\n\n+\n\n@b\nA\n+\nI\n@c\n\n+\n\n")
    assert reader.read(grant, "facts").json["readSample"] == {"count": 3, "truncated": False}
    assert rows(reader, grant, "Read length", [0, 1]).json["columns"] == [[0, 1], [2, 1]]
    assert rows(reader, grant, "Quality by position", [0, 1]).json["columns"] == [[1], [1]]
    assert rows(reader, grant, "GC", [0, 1]).json["columns"] == [[0], [1]]
    assert rows(reader, grant, "Duplicates", [0, 1]).json["columns"] == [[1, 2], [1, 1]]


def test_fastq_counts_a_dot_as_an_uncalled_base(reader: Reader, host: Host) -> None:
    grant = put(host, "uncalled.fastq", b"@a\nG.\n+\nII\n")
    assert rows(reader, grant, "Read length", [0, 1]).json["columns"] == [[2], [1]]
    assert rows(reader, grant, "GC", [0, 1]).json["columns"] == [[100], [1]]


def test_fastq_accepts_blank_final_lines(reader: Reader, host: Host) -> None:
    grant = put(host, "padded.fastq", b"@a\nG\n+\nI\n\n\r\n")
    assert reader.read(grant, "facts").json["readSample"] == {"count": 1, "truncated": False}


def test_fastq_interpolates_quartiles_and_rounds_gc_ties_up(reader: Reader, host: Host) -> None:
    grant = put(host, "statistics.fq", b"@a\n" + b"G" + b"A" * 7 + b"\n+\n" + b"!" * 8 + b'\n@b\nN\n+\n"\n')
    assert rows(reader, grant, "Quality by position", list(range(6)), count=1).json["columns"] == [[1], [2], [0.5], [0.25], [0.5], [0.75]]
    assert rows(reader, grant, "GC", [0, 1]).json["columns"] == [[13], [1]]


def test_fastq_counts_uracil_as_a_called_base(reader: Reader, host: Host) -> None:
    grant = put(host, "rna.fastq", b"@rna\nGCAu\n+\nIIII\n")
    assert rows(reader, grant, "GC", [0, 1]).json["columns"] == [[50], [1]]


@pytest.mark.parametrize(
    ("name", "data"),
    [
        ("bad.gmt", b"set\tdescription\t"),
        ("bad.biom", b'{"matrix_type":"sparse","shape":[1,1],"rows":[{"id":"T"}],"columns":[{"id":"S"}],"data":[[1,0,1]]}'),
        ("bad.fastq", b"@read\nAC\n+\nI\n"),
        ("cut.fq", b"@read\nAC\n+\n"),
        ("cut-empty.fq", b"@read\n\n+\n"),
        ("inside.fq", b"@a\nG\n+\nI\n\n@b\nA\n+\nI\n"),
        ("cut.fastq.gz", gzip.compress(b"@read\nAC\n+\nII\n", mtime=0)[:-4]),
    ],
)
def test_invalid_layout(reader: Reader, host: Host, name: str, data: bytes) -> None:
    assert reader.read(put(host, name, data), "facts").refusal == (422, "unsupported")


@pytest.mark.parametrize("name", ["big.gmt", "big.biom"])
def test_science_table_source_limit(reader: Reader, host: Host, name: str) -> None:
    with (host.folder / name).open("wb") as file:
        file.truncate(SCIENCE_TABLE_BYTES + 1)
    assert reader.read(host.grant(name), "facts").refusal == (422, "too-large")


@pytest.mark.parametrize("extra", [0, 1])
def test_gmt_membership_limit(reader: Reader, host: Host, extra: int) -> None:
    limit = 1_000_000
    gmt = "SET\tdescription\t" + "\t".join(str(index) for index in range(limit + extra))
    answer = reader.read(put(host, "many.gmt", gmt.encode()), "facts")
    if extra:
        assert answer.refusal == (422, "too-large")
    else:
        assert answer.json["tables"][0]["rows"] == limit


def test_fastq_summarizes_long_reads(reader: Reader, host: Host) -> None:
    limit = 10_000
    header = b"@" + b"a" * limit + b"\n"
    prefix = b"A" * limit
    tail = 3 * limit

    def record(base: bytes) -> bytes:
        return header + prefix + base * tail + b"\n+\n" + b"I" * (limit + tail) + b"\n"

    grant = put(host, "long.fastq.gz", gzip.compress(record(b"G") * 2 + record(b"C")))
    facts = reader.read(grant, "facts").json
    assert facts["readSample"] == {"count": 3, "truncated": False, "qualityPositions": limit}
    assert facts["tables"][0]["rows"] == limit
    assert rows(reader, grant, "Quality by position", [0, 1, 2], first=limit - 1).json["columns"] == [[limit], [3], [40]]
    assert rows(reader, grant, "Read length", [0, 1]).json["columns"] == [[limit + tail], [3]]
    assert rows(reader, grant, "GC", [0, 1]).json["columns"] == [[75], [3]]
    assert rows(reader, grant, "Duplicates", [0, 1]).json["columns"] == [[1, 2], [1, 1]]


@pytest.mark.parametrize("extra", [0, 1])
def test_fastq_read_limit(reader: Reader, host: Host, extra: int) -> None:
    grant = put(host, "many.fastq.gz", gzip.compress(b"@read\nA\n+\nI\n" * (FASTQ_READS + extra) + b"\n"))
    facts = reader.read(grant, "facts").json
    assert facts["readSample"] == {"count": FASTQ_READS, "truncated": extra == 1}


def test_fastq_prefix_cut_inside_record(reader: Reader, host: Host) -> None:
    record = b"@" + b"a" * 9_999 + b"\nG\n+\nI\n"
    count, partial = divmod(FASTQ_BYTES, len(record))
    assert partial
    name = "prefix.fastq.gz"
    with gzip.open(host.folder / name, "wb") as file:
        for _ in range(count + 1):
            file.write(record)
    assert reader.read(host.grant(name), "facts").json["readSample"] == {"count": count, "truncated": True}
