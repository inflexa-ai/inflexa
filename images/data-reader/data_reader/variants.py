"""Variants of samples (VCF, plain or in BGZF): what the file lists at some places. It calls nothing itself."""

import json
import re
from collections import Counter
from collections.abc import Iterator
from math import isfinite
from typing import Any

from data_reader import bgzf
from data_reader.errors import ReadError
from data_reader.limits import GENOME_HEAD_BYTES, GENOTYPES, MIB
from data_reader.remote import Range, Remote
from data_reader.report import Report
from data_reader.request import Place, Read, Variants

_FIRST = b"##fileformat=VCF"
_PIECE_BYTES = 8 * MIB
_LINE_BYTES = 64 * MIB
_FIXED = 8
_CONTIG = re.compile(r"##contig=<(.*)>")
_ID, _LENGTH = re.compile(r"(?:^|,)ID=([^,]+)"), re.compile(r"(?:^|,)length=([0-9]{1,18})(?:,|$)")
_END = re.compile(rb"(?:^|;)END=([0-9]{1,18})(?:;|$)")
# The text of an allele or of an ID can have a million bases. An answer has this many of its letters.
_TEXT = 100
# The other alleles of one variant that an answer names.
_SHOWN = 10
_ALLELES = re.compile(rb"[/|]")
_BASES = re.compile(r"[ACGTNacgtn]+")
# The alleles that stand for each base that is not there: a file of all places (gVCF) has them in its blocks.
_NO_ALLELES = (".", "<NON_REF>", "<*>")
_KINDS = {"snv": "snvs", "indel": "indels", "other": "others"}


def is_variants(remote: Remote, file: Range, first: bytes) -> bool:
    if bgzf.is_bgzf(first):
        return bgzf.starts_with(remote, file, _FIRST)
    return first.startswith(_FIRST[: len(first)])


class VariantFile:
    """A VCF file. Without an index, a read goes through the whole file."""

    def __init__(self, remote: Remote, file: Range, index: Range | None, report: Report) -> None:
        report.format = "vcf"
        self._remote, self._file, self._index = remote, file, index
        remote.seek(file[0])
        self._is_packed = bgzf.is_bgzf(remote.read(16))
        if self._is_packed and not bgzf.is_whole(remote, file):
            raise ReadError("unsupported", "layout")
        self.sequences: dict[str, int | None] = {}
        taken = 0
        for line in self._lines(None):
            if (taken := taken + len(line)) > GENOME_HEAD_BYTES or not line.startswith(b"#"):
                raise ReadError("unsupported", "layout")
            text = line.decode("utf-8", "replace").rstrip("\r\n")
            if not text.startswith("##"):
                columns = text.split("\t")
                break
            if (contig := _CONTIG.fullmatch(text)) and (name := _ID.search(contig[1])):
                length = _LENGTH.search(contig[1])
                self.sequences[name[1]] = int(length[1]) if length else None
        else:
            raise ReadError("unsupported", "layout")
        if columns[0] != "#CHROM" or len(columns) < _FIXED:
            raise ReadError("unsupported", "layout")
        self.samples = columns[_FIXED + 1 :]
        if len(set(self.samples)) != len(self.samples):
            raise ReadError("unsupported", "layout")

    def answer(self, read: Read) -> bytes:
        if read.kind == "facts":
            facts = {
                "viewer": "variants",
                "sequences": [{"name": name, "length": length} for name, length in (self.sequences or self._named()).items()],
                "samples": self.samples,
                "indexed": self._index is not None,
            }
            return json.dumps(facts).encode()
        if not isinstance(read.about, Variants):
            raise ReadError("not_found", "name")
        return json.dumps(self._variants(read.about, read.limit)).encode()

    def _named(self) -> dict[str, int | None]:
        """The sequences of a file whose head names none, from its index or from its lines."""
        if (index := self._checked_index()) and index.names:
            return dict.fromkeys(index.names)
        return dict.fromkeys(line.partition(b"\t")[0].decode("utf-8", "replace") for line in self._lines(None) if not line.startswith(b"#"))

    def _checked_index(self) -> bgzf.Index | None:
        """The index, when it names a record. With a line after its last one, it is of another file or of an older one, and the places of
        the others would look empty."""
        if self._index is None:
            return None
        index = bgzf.Index(self._remote, self._index)
        if index.names is None:
            raise ReadError("unsupported", "layout")
        if (end := index.end()) is None:
            return None
        if bgzf.after(self._remote, self._file, end, 1):
            raise ReadError("unsupported", "layout")
        return index

    def _variants(self, asked: Variants, most: int) -> dict[str, Any]:
        places = {name: at for at, name in enumerate(self.samples)}
        if any(name not in places for name in asked.samples):
            raise ReadError("not_found", "name")
        shown = {name: places[name] for name in asked.samples or self.samples[:GENOTYPES]}
        found = [_Listed(place) for place in asked.places]
        listed: list[dict[str, Any]] = []
        for line in self._lines(asked.places):
            sequence, _, _ = line.partition(b"\t")
            name = sequence.decode("utf-8", "replace")
            mine = [one for one in found if one.place.sequence == name]
            if not mine:
                continue
            record = _Record(line, len(self.samples))
            mine = [one for one in mine if record.first <= one.place.last and record.last >= one.place.first]
            for one in mine:
                one.add(record)
            if mine and record.is_variant and len(listed) < most:
                listed.append({"places": [found.index(one) for one in mine], "sequence": name, **record.told(shown)})
        return {"places": [one.told() for one in found], "variants": listed}

    def _lines(self, places: tuple[Place, ...] | None) -> Iterator[bytes]:
        """The lines of the file, or only the ones that can touch the places."""
        rest = b""
        for part in self._parts(places):
            data = rest + part
            end = data.rfind(b"\n") + 1
            rest = data[end:]
            if len(rest) > _LINE_BYTES:
                raise ReadError("unsupported", "layout")
            for line in data[:end].splitlines():
                if line and (places is None or not line.startswith(b"#")):
                    yield line
        if rest and (places is None or not rest.startswith(b"#")):
            yield rest

    def _parts(self, places: tuple[Place, ...] | None) -> Iterator[bytes]:
        if not self._is_packed:
            for start in range(*self._file, _PIECE_BYTES):
                self._remote.seek(start)
                yield self._remote.read(min(_PIECE_BYTES, self._file[1] - start))
            return
        spans = [bgzf.whole(self._file)]
        if places is not None and (index := self._checked_index()) and index.names:
            numbers = {name: at for at, name in enumerate(index.names)}
            asked = [(numbers[one.sequence], one) for one in places if one.sequence in numbers]
            spans = bgzf.joined([span for at, one in asked for span in index.spans(at, one.first - 1, one.last)])
        for _, part in bgzf.unpacked(self._remote, self._file, spans, bgzf.PIECE_BYTES if places else 1):
            yield part


class _Record:
    def __init__(self, line: bytes, samples: int) -> None:
        fields = line.split(b"\t")
        if len(fields) != (_FIXED + 1 + samples if samples else len(fields)) or len(fields) < _FIXED:
            raise ReadError("unsupported", "layout")
        self._id, self._ref, alts, quality, self._filter = (one.decode("utf-8", "replace") for one in fields[2:7])
        self.first = int(fields[1])
        self._quality = None if quality == "." else float(quality)
        if self._quality is not None and not isfinite(self._quality):
            raise ReadError("unsupported", "layout")
        end = _END.search(fields[7])
        self.last = max(self.first + len(self._ref) - 1, int(end[1]) if end else 0)
        self._alts = alts.split(",")
        self.is_variant = any(alt not in _NO_ALLELES for alt in self._alts)
        self._form = fields[_FIXED].split(b":") if samples else []
        self._fields = fields[_FIXED + 1 :]

    @property
    def kind(self) -> str:
        alts = [alt for alt in self._alts if alt not in (*_NO_ALLELES, "*")]
        if not all(_BASES.fullmatch(alt) for alt in alts):
            return "other"
        return "snv" if len(self._ref) == 1 and all(len(alt) == 1 for alt in alts) else "indel"

    @property
    def passes(self) -> bool | None:
        """Whether the filters of the caller let the variant pass. None: the file has no filters for it."""
        return None if self._filter == "." else self._filter == "PASS"

    def told(self, shown: dict[str, int]) -> dict[str, Any]:
        return {
            "position": self.first,
            "id": None if self._id == "." else _short(self._id),
            "ref": _short(self._ref),
            "alts": [_short(alt) for alt in self._alts[:_SHOWN]],
            "altCount": len(self._alts),
            "kind": self.kind,
            "quality": self._quality,
            "filter": None if self._filter == "." else _short(self._filter),
            "genotypes": self._counts(),
            "samples": {name: self._genotype(self._fields[at]) for name, at in shown.items()},
        }

    def _counts(self) -> dict[str, int]:
        counts = dict.fromkeys(("reference", "one", "all", "missing"), 0)
        if self._form[:1] == [b"GT"]:
            for text, count in Counter(field.partition(b":")[0] for field in self._fields).items():
                counts[_genotype_of(text)] += count
        else:
            counts["missing"] = len(self._fields)
        return counts

    def _genotype(self, field: bytes) -> dict[str, Any]:
        told = dict(zip(self._form, field.split(b":"), strict=False))

        def number(name: bytes) -> int | None:
            text = told.get(name, b"")
            return int(text) if text.isdigit() and len(text) < 16 else None

        depths = told.get(b"AD", b"").split(b",")
        return {
            "genotype": _short(told[b"GT"].decode("latin-1")) if b"GT" in told else None,
            "depth": number(b"DP"),
            "quality": number(b"GQ"),
            "alleleDepths": [int(one) for one in depths[: _SHOWN + 1]] if all(one.isdigit() and len(one) < 16 for one in depths) else None,
        }


def _short(text: str) -> str:
    return text if len(text) <= _TEXT else f"{text[:_TEXT]}…"


def _genotype_of(text: bytes) -> str:
    """How many of the alleles of a sample are not the one of the reference."""
    alleles = _ALLELES.split(text)
    if any(not one.isdigit() for one in alleles):
        return "missing"
    others = sum(one != b"0" for one in alleles)
    return "reference" if not others else "all" if others == len(alleles) else "one"


class _Listed:
    """The records at one place."""

    def __init__(self, place: Place) -> None:
        self.place = place
        self._counts = dict.fromkeys(("variants", "passing", "refused", "snvs", "indels", "others", "referenceRecords"), 0)

    def add(self, record: _Record) -> None:
        if not record.is_variant:
            self._counts["referenceRecords"] += 1
            return
        self._counts["variants"] += 1
        self._counts[_KINDS[record.kind]] += 1
        if record.passes is not None:
            self._counts["passing" if record.passes else "refused"] += 1

    def told(self) -> dict[str, int]:
        return self._counts
