"""Broken FCS, MGF, COOL, SAS, SPSS, and Stata files. Each gives an answer of the contract, and no file stops the reads of another one."""

import random
from collections.abc import Iterator
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any

import pytest

from tests.client import Answer, Reader
from tests.host import Host
from tests.test_contacts import contacts, write
from tests.test_datafiles import FRAME, WRITERS
from tests.test_fcs import fcs, spillover
from tests.test_mgf import LIST

REFUSALS = {(404, "not_found"), (422, "unsupported"), (422, "too-large")}
READS: dict[str, list[dict[str, Any]]] = {
    "cells": [{"kind": "map", "map": "FSC-A / SSC-A"}, {"kind": "column", "column": "CD20 (FITC-A)"}],
    "table": [{"kind": "rows", "table": "", "columns": [0, 1, 2, 3, 4], "from": 0, "count": 3}],
    "contacts": [{"kind": "contacts", "resolution": 0, "x": [0, 31], "y": [0, 31], "balanced": False}],
    "spectra": [{"kind": "scans", "from": 0, "count": 9}, {"kind": "spectrum", "scan": 0, "mz": None}],
}
FORMS = {"fcs": "cells", "mgf": "spectra", "cool": "contacts", **dict.fromkeys(WRITERS, "table")}


class Broken:
    def __init__(self, reader: Reader, host: Host, folder: Path) -> None:
        self.reader, self.host, self.path = reader, host, folder / "broken"

    def good(self, form: str) -> bytes:
        if form == "cool":
            write(self.path, contacts())
        elif form in WRITERS:
            WRITERS[form](self.path, FRAME)
        else:
            self.path.write_bytes(fcs(names={"SPILL": spillover()}) if form == "fcs" else LIST)
        return self.path.read_bytes()

    def answers(self, form: str) -> list[Answer]:
        grant = self.host.grant(self.path.name)
        with ThreadPoolExecutor(3) as pool:
            return list(pool.map(lambda read: self.reader.read(grant, **read), [{"kind": "facts"}, *READS[FORMS[form]]]))


@pytest.fixture
def broken(reader: Reader, host: Host, files: Path) -> Iterator[Broken]:
    made = Broken(reader, host, files)
    yield made
    made.path.unlink(missing_ok=True)


def shown(answer: Answer) -> Any:
    return answer.refusal if answer.status != 200 else (answer.json, {name: values.tobytes() for name, values in answer.arrays.items()})


@pytest.mark.parametrize("form", FORMS)
def test_a_file_that_is_cut_opens_as_a_whole_or_not(broken: Broken, form: str) -> None:
    data = broken.good(form)
    whole = broken.answers(form)
    assert [answer.status for answer in whole] == [200] * len(whole)
    good = [shown(answer) for answer in whole]
    for part in range(1, 12):
        broken.path.write_bytes(data[: len(data) * part // 12])
        for before, answer in zip(good, broken.answers(form), strict=True):
            # These two do not tell how much they hold. A cut between two spectra or two rows thus gives a good file with fewer of them.
            assert shown(answer) == before or answer.refusal in REFUSALS or form in ("mgf", "xpt")


@pytest.mark.parametrize("form", FORMS)
def test_wrong_bytes(broken: Broken, reader: Reader, host: Host, form: str) -> None:
    data = broken.good(form)
    chance = random.Random(form)
    for _ in range(25):
        wrong = bytearray(data)
        for _ in range(chance.choice([1, 4, 40])):
            # Most of the structure is at the start of these files.
            at = chance.randrange(min(len(wrong), chance.choice([600, 6_000, len(wrong)])))
            wrong[at] = chance.choice([0, 1, 0x7F, 0xFF, chance.randrange(256)])
        broken.path.write_bytes(wrong)
        for answer in broken.answers(form):
            assert answer.status == 200 or answer.refusal in REFUSALS
    assert reader.read(host.grant("by_cell.h5ad"), "facts").status == 200
