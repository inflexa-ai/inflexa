"""The viewer that a file is for."""

from collections.abc import Sequence

from data_reader import cells_hdf5, cells_r, contacts, datafile, fcs, mgf, tables, tenx
from data_reader.cells import Cells
from data_reader.decoder import delimiter_of, is_named_r, is_named_slide
from data_reader.errors import ReadError
from data_reader.hdf5 import Hdf5
from data_reader.r import RFile, is_r
from data_reader.remote import Range, Remote
from data_reader.report import Report
from data_reader.request import Read
from data_reader.scan import Scan, is_parquet
from data_reader.spectra import InstrumentRun, Spectra, is_run
from data_reader.tiles import Images, is_image
from data_reader.workbook import Workbook, is_workbook


def answer_of(remote: Remote, path: str, read: Read, report: Report, folder: Sequence[tuple[str, Range]] = ()) -> bytes:
    """`folder` has the files of a format that is a folder: a slide, or a matrix of 10x."""
    if folder and is_named_slide(folder[0][0]):
        return Images(remote, report, folder).answer(read)
    if folder:
        return Cells(tenx.opened(remote, folder), report).answer(read)
    first = remote.read(16)
    named_r, delimiter = is_named_r(path), delimiter_of(path)
    if delimiter is None and is_r(first) != named_r:
        raise ReadError("unsupported", "layout")
    remote.seek(0)
    if delimiter or is_parquet(first):
        return Scan(remote, delimiter, report).answer(read)
    if is_image(first):
        return Images(remote, report).answer(read)
    if is_workbook(first):
        return Workbook(remote, first, report).answer(read)
    if form := datafile.format_of(first):
        return datafile.Datafile(remote, form, report).answer(read)
    if is_run(first):
        return Spectra(InstrumentRun(remote), report).answer(read)
    if fcs.is_fcs(first):
        return Cells(fcs.opened(remote), report).answer(read)
    if not named_r and mgf.is_mgf(remote):
        return Spectra(mgf.SpectrumList(remote), report).answer(read)
    if not named_r:
        hdf5 = Hdf5(remote)
        if form := contacts.format_of(hdf5.file):
            return contacts.Contacts(hdf5, form, report).answer(read)
        return Cells(cells_hdf5.opened(hdf5), report).answer(read)
    file = RFile(remote, cells_r.NEVER_NEEDED | (set() if read.kind == "feature" else {cells_r.NUMBERS}))
    studies = cells_r.studies(file)
    report.format = file.format
    # A viewer of cells has one study, and the reader must not choose between two.
    if len(studies) == 1:
        return Cells(cells_r.opened(file, studies[0]), report).answer(read)
    if not studies and (found := tables.tables(file)):
        return tables.answer(file, found, read)
    if read.kind != "facts":
        raise ReadError("not_found", "name")
    return tables.summary(file)
