"""Named tables from bounded reads of scientific files."""

import io
import json
import math
import re
from collections import Counter
from collections.abc import Iterator
from typing import Literal, NamedTuple

import numpy as np

from data_reader import tables
from data_reader.errors import ReadError
from data_reader.gzipped import unpacked
from data_reader.hdf5 import Array
from data_reader.limits import MIB
from data_reader.remote import Remote
from data_reader.report import Report
from data_reader.request import Read

SCIENCE_TABLE_BYTES = 16 * MIB
GMT_ROWS = 1_000_000
BIOM_ROWS = 250_000
FASTQ_BYTES = 64 * MIB
FASTQ_READS = 100_000
FASTQ_QUALITY_POSITIONS = 10_000
PHRED_SCORES = 94
GMT_GENE = re.compile(r"[^\t]+")
FASTQ_BASES = re.compile(rb"[A-Za-z.]*")

Format = Literal["gmt", "biom", "fastq"]
Kind = Literal["text", "number", "integer"]
Cell = str | int | float


class Table(NamedTuple):
    name: str
    columns: tuple[tuple[str, Kind], ...]
    rows: list[tuple[Cell, ...]]

    def answer(self, read: Read) -> bytes:
        if read.kind == "rows" and max(read.columns) < len(self.columns):
            rows = self.rows[read.first : read.first + read.count]
            return tables.encoded(read, len(self.rows), ([row[at] for at in read.columns] for row in rows))
        if read.kind == "aggregate":

            def load(at: int) -> tuple[Kind, Iterator[Cell]]:
                return self.columns[at][1], (row[at] for row in self.rows)

            return tables.Loaded(len(self.rows), [name for name, _ in self.columns], load, missing_text=()).answer(read)
        raise ReadError("not_found", "name")


def format_of(path: str) -> Format | None:
    name = path.casefold()
    if name.endswith(".gmt"):
        return "gmt"
    if name.endswith(".biom"):
        return "biom"
    if name.removesuffix(".gz").endswith((".fastq", ".fq")):
        return "fastq"
    return None


def answer(remote: Remote, form: Format, read: Read, report: Report) -> bytes:
    report.format = form
    if read.kind not in ("facts", "rows", "aggregate"):
        raise ReadError("not_found", "name")

    sample = None
    if form == "fastq":
        found, sample = _fastq(remote)
    else:
        if remote.size > SCIENCE_TABLE_BYTES:
            raise ReadError("too-large", "source_bytes", needed=remote.size)
        data = remote.read()
        found = [_gmt(data)] if form == "gmt" else _biom(data)

    if read.kind == "facts":
        facts = [
            {"name": table.name, "rows": len(table.rows), "columns": [{"name": name, "kind": kind} for name, kind in table.columns]}
            for table in found
        ]
        return json.dumps({"viewer": "table", "tables": facts, **({"readSample": sample} if sample is not None else {})}).encode()

    name = read.name if read.kind == "rows" else read.table
    selected = next((table for table in found if table.name == name), None)
    if selected is None:
        raise ReadError("not_found", "name")
    return selected.answer(read)


def _gmt(data: bytes) -> Table:
    memberships: dict[tuple[Cell, ...], None] = {}
    for raw in io.BytesIO(data.removeprefix(b"\xef\xbb\xbf")):
        line = raw.rstrip(b"\r\n").decode()
        if not line:
            continue
        name_end = line.find("\t")
        description_end = line.find("\t", name_end + 1)
        if name_end <= 0 or description_end < 0:
            raise ReadError("unsupported", "layout")
        name = line[:name_end]
        for match in GMT_GENE.finditer(line, description_end + 1):
            memberships[name, match[0]] = None
            if len(memberships) > GMT_ROWS:
                raise ReadError("too-large", "address_space")

    if not memberships:
        raise ReadError("unsupported", "layout")
    return Table("Sets", (("set", "text"), ("gene", "text")), list(memberships))


def _ids(axis: object) -> list[str]:
    if not isinstance(axis, list):
        raise ReadError("unsupported", "layout")
    if len(axis) > BIOM_ROWS:
        raise ReadError("too-large", "address_space")
    ids: list[str] = []
    for entry in axis:
        if not isinstance(entry, dict) or not isinstance(name := entry.get("id"), str) or not name:
            raise ReadError("unsupported", "layout")
        try:
            name.encode()
        except UnicodeEncodeError:
            raise ReadError("unsupported", "layout") from None
        ids.append(name)
    if len(set(ids)) != len(ids):
        raise ReadError("unsupported", "layout")
    return ids


def _count(value: object) -> float:
    if isinstance(value, bool) or not isinstance(value, int | float) or not math.isfinite(value) or value < 0:
        raise ReadError("unsupported", "layout")
    return float(value)


def _biom(data: bytes) -> list[Table]:
    matrix: object = json.loads(data)
    if not isinstance(matrix, dict):
        raise ReadError("unsupported", "layout")
    taxa, samples = _ids(matrix.get("rows")), _ids(matrix.get("columns"))
    shape, entries, layout = matrix.get("shape"), matrix.get("data"), matrix.get("matrix_type")
    if not isinstance(shape, list) or shape != [len(taxa), len(samples)] or any(type(size) is not int for size in shape):
        raise ReadError("unsupported", "layout")
    if not isinstance(entries, list):
        raise ReadError("unsupported", "layout")

    abundance: list[tuple[Cell, ...]] = []
    if layout == "sparse":
        if len(entries) > BIOM_ROWS:
            raise ReadError("too-large", "address_space")
        seen: set[tuple[int, int]] = set()
        for entry in entries:
            if not isinstance(entry, list) or len(entry) != 3:
                raise ReadError("unsupported", "layout")
            row, col, value = entry
            if type(row) is not int or type(col) is not int or not (0 <= row < len(taxa) and 0 <= col < len(samples)):
                raise ReadError("unsupported", "layout")
            if (row, col) in seen:
                raise ReadError("unsupported", "layout")
            seen.add((row, col))
            if count := _count(value):
                abundance.append((taxa[row], samples[col], count))
    elif layout == "dense":
        if len(taxa) * len(samples) > BIOM_ROWS:
            raise ReadError("too-large", "address_space")
        if len(entries) != len(taxa):
            raise ReadError("unsupported", "layout")
        for taxon, row_values in zip(taxa, entries, strict=True):
            if not isinstance(row_values, list) or len(row_values) != len(samples):
                raise ReadError("unsupported", "layout")
            for sample, value in zip(samples, row_values, strict=True):
                if count := _count(value):
                    abundance.append((taxon, sample, count))
    else:
        raise ReadError("unsupported", "layout")
    return [
        Table("Abundance", (("taxon", "text"), ("sample", "text"), ("count", "number")), abundance),
        Table("Taxa", (("taxon", "text"),), [(taxon,) for taxon in taxa]),
        Table("Samples", (("sample", "text"),), [(sample,) for sample in samples]),
    ]


class PrefixEnd(Exception):
    pass


def _fastq_lines(remote: Remote) -> Iterator[bytes]:
    left = FASTQ_BYTES
    pending = bytearray()
    for chunk in unpacked(remote, (0, remote.size)):
        cut = len(chunk) > left
        piece = chunk[:left]
        left -= len(piece)
        start = 0
        while (end := piece.find(b"\n", start)) != -1:
            line = piece[start:end]
            if pending:
                pending.extend(line)
                line = bytes(pending)
                pending.clear()
            yield line.removesuffix(b"\r")
            start = end + 1
        pending.extend(piece[start:])
        if cut:
            raise PrefixEnd
    if pending:
        yield bytes(pending)


def _fastq(remote: Remote) -> tuple[list[Table], dict[str, int | bool]]:
    lengths: Counter[int] = Counter()
    gc: Counter[int] = Counter()
    copies: Counter[bytes] = Counter()
    quality = np.zeros((FASTQ_QUALITY_POSITIONS, PHRED_SCORES), dtype=np.uint32)
    positions = np.arange(FASTQ_QUALITY_POSITIONS)
    lines = _fastq_lines(remote)
    count, longest, truncated = 0, 0, False
    blank = False
    try:
        for header in lines:
            if not header:
                blank = True
                continue
            if count == FASTQ_READS:
                truncated = True
                break
            if blank or not header.startswith(b"@") or len(header) < 2:
                raise ReadError("unsupported", "layout")
            sequence, separator, scores = (next(lines, None) for _ in range(3))
            if sequence is None or not separator or not separator.startswith(b"+") or scores is None:
                raise ReadError("unsupported", "layout")
            if len(sequence) != len(scores) or (scores and (min(scores) < 33 or max(scores) > 126)) or not FASTQ_BASES.fullmatch(sequence):
                raise ReadError("unsupported", "layout")
            size = len(sequence)
            longest = max(longest, size)
            count += 1
            lengths[size] += 1
            sequence = sequence.upper()
            copies[sequence] += 1
            strong = sequence.count(b"G") + sequence.count(b"C")
            called = strong + sequence.count(b"A") + sequence.count(b"T") + sequence.count(b"U")
            if called:
                gc[(200 * strong + called) // (2 * called)] += 1
            observed = min(size, FASTQ_QUALITY_POSITIONS)
            quality[positions[:observed], np.frombuffer(scores, dtype=np.uint8, count=observed) - 33] += 1
    except PrefixEnd:
        truncated = True

    if not count:
        raise ReadError("unsupported", "layout")
    sample: dict[str, int | bool] = {"count": count, "truncated": truncated}
    if longest > FASTQ_QUALITY_POSITIONS:
        sample["qualityPositions"] = FASTQ_QUALITY_POSITIONS
    return [
        Table(
            "Quality by position",
            (("position", "integer"), ("reads", "integer"), ("mean", "number"), ("q1", "number"), ("median", "number"), ("q3", "number")),
            [_quality_at(at, counts) for at, counts in enumerate(quality[:longest], 1)],
        ),
        Table("Read length", (("length", "integer"), ("reads", "integer")), sorted(lengths.items())),
        Table("GC", (("gc_percent", "integer"), ("reads", "integer")), sorted(gc.items())),
        Table("Duplicates", (("copies", "integer"), ("sequences", "integer")), sorted(Counter(copies.values()).items())),
    ], sample


def _quality_at(position: int, counts: Array) -> tuple[Cell, ...]:
    cumulative = counts.cumsum()
    reads = int(cumulative[-1])

    def quartile(fraction: float) -> float:
        rank = (reads - 1) * fraction
        low = int(cumulative.searchsorted(math.floor(rank), side="right"))
        high = int(cumulative.searchsorted(math.ceil(rank), side="right"))
        return low + (high - low) * (rank - math.floor(rank))

    mean = float(counts @ np.arange(PHRED_SCORES)) / reads
    return position, reads, mean, quartile(0.25), quartile(0.5), quartile(0.75)
