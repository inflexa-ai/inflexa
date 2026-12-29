"""Alignments of reads to a genome (BAM): how many reads cover each base of some places.

The count is the one of `samtools depth`: a read covers the bases that it has, and not the ones of a deletion or of an intron. Reads that
are not mapped, a second place of a read, the copies of one molecule, and reads that the instrument refused do not count.
"""

import json
import struct
from collections.abc import Iterator, Sequence
from typing import Any

import numpy as np

from data_reader import bgzf
from data_reader.errors import ReadError
from data_reader.hdf5 import Array
from data_reader.limits import GAPS, GENOME_HEAD_BYTES
from data_reader.remote import Range, Remote
from data_reader.report import Report
from data_reader.request import Coverage, Place, Read

_MAGIC = b"BAM\1"
# The part of a record that has the same size in each one, with the size of the record in front.
_FIXED = 36
_FIELDS = np.dtype(
    [
        ("size", "<i4"),
        ("sequence", "<i4"),
        ("first", "<i4"),
        ("name", "u1"),
        ("quality", "u1"),
        ("bin", "<u2"),
        ("steps", "<u2"),
        ("flag", "<u2"),
        ("bases", "<i4"),
        ("rest", "V12"),
    ]
)
# Not mapped, a second place, refused, and a copy.
_LEFT_OUT = 0x4 | 0x100 | 0x200 | 0x400
# Of the nine kinds of a step (MIDNSHP=X): the ones that go forward on the genome, and the ones with a base of the read there.
_FORWARD = np.array([1, 0, 1, 1, 0, 0, 0, 1, 1] + 7 * [0], "i8")
_COVERS = np.array([1, 0, 0, 0, 0, 0, 0, 1, 1] + 7 * [0], "?")
# A record with more steps than its field can count has these two, and the real ones in a tag.
_STEPS_IN_A_TAG = (4, 3)
_RECORD_BYTES = 64 << 20
_NO_SEQUENCE = b"\xff\xff\xff\xff"


def is_alignments(remote: Remote, file: Range, first: bytes) -> bool:
    if not bgzf.is_bgzf(first):
        return False
    return bgzf.starts_with(remote, file, _MAGIC)


class Alignments:
    """A BAM file. Without an index, a read goes through the whole file."""

    def __init__(self, remote: Remote, file: Range, index: Range | None, report: Report) -> None:
        report.format = "bam"
        self._remote, self._file, self._index = remote, file, index
        if not bgzf.is_whole(remote, file):
            raise ReadError("unsupported", "layout")
        self._read_head()

    def _read_head(self) -> None:
        held = bytearray()
        parts = bgzf.unpacked(self._remote, self._file, [bgzf.whole(self._file)], 1)

        def take(at: int, count: int) -> bytes:
            while len(held) < at + count:
                if count < 0 or at + count > GENOME_HEAD_BYTES:
                    raise ReadError("unsupported", "layout")
                part = next(parts, None)
                if part is None:
                    raise ReadError("unsupported", "layout")
                held.extend(part[1])
            return bytes(held[at : at + count])

        [length] = struct.unpack("<i", take(4, 4))
        text = take(8, length).decode("utf-8", "replace")
        at = 12 + length
        [count] = struct.unpack("<i", take(at - 4, 4))
        self.sequences: list[tuple[str, int]] = []
        for _ in range(count):
            [named] = struct.unpack("<i", take(at, 4))
            name = take(at + 4, named)
            [bases] = struct.unpack("<i", take(at + 4 + named, 4))
            self.sequences.append((name.rstrip(b"\0").decode("latin-1"), bases))
            at += 8 + named
        self._records_at = at
        lines = [dict(part.partition(":")[::2] for part in line.split("\t")[1:]) | {"": line[:3]} for line in text.splitlines()]
        self.samples = list(dict.fromkeys(line["SM"] for line in lines if line[""] == "@RG" and "SM" in line))
        self._is_sorted = any(line[""] == "@HD" and line.get("SO") == "coordinate" for line in lines)

    def answer(self, read: Read) -> bytes:
        if read.kind == "facts":
            facts = {
                "viewer": "alignments",
                "sequences": [{"name": name, "length": length} for name, length in self.sequences],
                "samples": self.samples,
                "indexed": self._index is not None,
            }
            return json.dumps(facts).encode()
        if not isinstance(read.about, Coverage):
            raise ReadError("not_found", "name")
        return json.dumps({"places": self._coverage(read.about)}).encode()

    def _coverage(self, asked: Coverage) -> list[dict[str, Any]]:
        numbers = {name: at for at, (name, _) in enumerate(self.sequences)}
        if any(place.sequence not in numbers for place in asked.places):
            raise ReadError("not_found", "name")
        if any(place.last > self.sequences[numbers[place.sequence]][1] for place in asked.places):
            raise ReadError("bad_request", "form")
        found = [_Depth(numbers[place.sequence], place, asked) for place in asked.places]
        for records in self._records(found):
            for one in found:
                one.add(records)
        return [one.told() for one in found]

    def _records(self, places: Sequence["_Depth"]) -> Iterator["_Records"]:
        """The records that can touch the places."""
        index = self._checked_index()
        if index is None:
            # The whole file, thus the head of it comes again.
            spans, skip = [bgzf.whole(self._file)], self._records_at
        else:
            spans, skip = bgzf.joined([span for one in places for span in index.spans(one.sequence, one.first, one.end)]), 0
        last = max((one.sequence, one.end) for one in places)
        rest, before = b"", 0
        for at, part in bgzf.unpacked(self._remote, self._file, spans):
            if at != before and rest:
                raise ReadError("unsupported", "layout")
            before = at
            if skip:
                part, skip = part[skip:], max(0, skip - len(part))
            data = rest + part
            starts, end = _starts(data)
            rest = data[end:]
            if len(rest) > _RECORD_BYTES:
                raise ReadError("too-large", "address_space", needed=len(rest))
            if not len(starts):
                continue
            records = _Records(data, starts, len(self.sequences))
            yield records
            if index is None and self._is_sorted and records.is_after(last):
                return
        if rest:
            raise ReadError("unsupported", "layout")

    def _checked_index(self) -> bgzf.Index | None:
        """The index, when it names a record. After its last one, only the reads with no place come: with another record there, the index is
        of another file or of an older one, and its places would look empty."""
        if self._index is None:
            return None
        index = bgzf.Index(self._remote, self._index)
        if index.count != len(self.sequences):
            raise ReadError("unsupported", "layout")
        if (end := index.end()) is None:
            return None
        following = bgzf.after(self._remote, self._file, end, 8)
        if following and following[4:] != _NO_SEQUENCE:
            raise ReadError("unsupported", "layout")
        return index


def _starts(data: bytes) -> tuple[Array, int]:
    """The place of each whole record, and the end of the last one."""
    starts, at, size_of = [], 0, struct.Struct("<i").unpack_from
    while at + 4 <= len(data):
        [size] = size_of(data, at)
        if size < _FIXED - 4:
            raise ReadError("unsupported", "layout")
        if at + 4 + size > len(data):
            break
        starts.append(at)
        at += 4 + size
    return np.array(starts, "i8"), at


class _Records:
    """Some records of the file, with each step that covers a base."""

    def __init__(self, data: bytes, starts: Array, sequences: int) -> None:
        octets = np.frombuffer(data, "u1")
        fields = octets[starts[:, None] + np.arange(_FIXED)].copy().view(_FIELDS).ravel()
        self.sequence, self.first = fields["sequence"], fields["first"].astype("i8")
        self.quality, self.flag = fields["quality"], fields["flag"]
        counts = fields["steps"].astype("i8")
        steps_at = starts + _FIXED + fields["name"]
        if ((self.sequence < -1) | (self.sequence >= sequences)).any() or (steps_at + 4 * counts > starts + 4 + fields["size"]).any():
            raise ReadError("unsupported", "layout")
        read = np.repeat(np.arange(len(starts)), counts)
        place = np.arange(len(read)) - np.repeat(np.cumsum(counts) - counts, counts)
        steps = octets[(steps_at[read] + 4 * place)[:, None] + np.arange(4)].copy().view("<u4").ravel()
        kind, length = steps & 15, (steps >> 4).astype("i8")
        if (kind > 8).any():
            raise ReadError("unsupported", "layout")
        long = np.flatnonzero(counts == 2)
        if len(long):
            at = np.cumsum(counts)[long] - 2
            if ((kind[at] == _STEPS_IN_A_TAG[0]) & (length[at] == fields["bases"][long]) & (kind[at + 1] == _STEPS_IN_A_TAG[1])).any():
                raise ReadError("unsupported", "layout")
        forward = length * _FORWARD[kind]
        gone = np.concatenate([[0], np.cumsum(forward)])
        firsts = np.concatenate([[0], np.cumsum(counts)])
        # How far a step is from the start of its read.
        start = self.first[read] + gone[:-1] - gone[firsts[:-1]][read]
        covers = _COVERS[kind]
        self.end = self.first + gone[firsts[1:]] - gone[firsts[:-1]]
        self.step_read, self.step_first, self.step_end = read[covers], start[covers], (start + length)[covers]

    def is_after(self, place: tuple[int, int]) -> bool:
        """Whether the last record starts after this place. The records with no sequence come last in a sorted file."""
        sequence, first = int(self.sequence[-1]), int(self.first[-1])
        return sequence < 0 or (sequence, first) >= place


class _Depth:
    """The reads over one place."""

    def __init__(self, sequence: int, place: Place, asked: Coverage) -> None:
        self.sequence, self.first, self.end = sequence, place.first - 1, place.last
        self._asked = asked
        self._change = np.zeros(self.end - self.first + 1, "i4")
        self._reads = self._left_out = self._low = 0

    def add(self, records: _Records) -> None:
        touches = (records.sequence == self.sequence) & (records.first < self.end) & (records.end > self.first)
        good = touches & (records.flag & _LEFT_OUT == 0)
        kept = good & (records.quality >= self._asked.quality)
        self._reads += int(np.count_nonzero(kept))
        self._left_out += int(np.count_nonzero(touches)) - int(np.count_nonzero(good))
        self._low += int(np.count_nonzero(good)) - int(np.count_nonzero(kept))
        mine = kept[records.step_read]
        first = np.clip(records.step_first[mine], self.first, self.end) - self.first
        end = np.clip(records.step_end[mine], self.first, self.end) - self.first
        size = len(self._change)
        self._change += (np.bincount(first, minlength=size) - np.bincount(end, minlength=size)).astype("i4")

    def told(self) -> dict[str, Any]:
        depth = np.cumsum(self._change[:-1])
        below = np.concatenate([[False], depth < self._asked.depth, [False]])
        edges = np.flatnonzero(below[1:] != below[:-1]).reshape(-1, 2)
        return {
            "bases": len(depth),
            "reads": self._reads,
            "leftOut": self._left_out,
            "lowQuality": self._low,
            "mean": float(depth.mean()),
            "min": int(depth.min()),
            "median": float(np.median(depth)),
            "max": int(depth.max()),
            "covered": int(np.count_nonzero(depth)),
            "enough": int(np.count_nonzero(depth >= self._asked.depth)),
            "gapCount": len(edges),
            "gaps": [[self.first + 1 + int(first), self.first + int(end)] for first, end in edges[:GAPS]],
        }
