"""The viewer that a file is for."""

from collections.abc import Sequence

from data_reader import (
    alignments,
    cells_hdf5,
    cells_r,
    cells_zarr,
    contacts,
    datafile,
    dicom,
    fcs,
    mgf,
    nifti,
    scientific_tables,
    tables,
    tenx,
    variants,
    volume,
)
from data_reader.cells import Cells
from data_reader.decoder import delimiter_of, has_index, is_named_matrix, is_named_r, is_named_slide, is_named_zarr
from data_reader.errors import ReadError
from data_reader.hdf5 import Hdf5
from data_reader.picture import slice_of
from data_reader.r import RFile, is_r
from data_reader.remote import Range, Remote
from data_reader.report import Report
from data_reader.request import InSlice, InVolume, Read
from data_reader.scan import Scan, is_parquet
from data_reader.spectra import InstrumentRun, Spectra, is_run
from data_reader.tiles import Images, is_image
from data_reader.workbook import Workbook, is_workbook


def answer_of(remote: Remote, path: str, read: Read, report: Report, folder: Sequence[tuple[str, Range]] = ()) -> bytes:
    """`folder` has the files of a format that is a folder: a slide, or a matrix of 10x."""
    named_r, delimiter = is_named_r(path), delimiter_of(path)
    files = folder or [(path, (0, remote.size))]
    if science_format := scientific_tables.format_of(path):
        remote.size = files[0][1][1]
        return scientific_tables.answer(remote, science_format, read, report)
    if not named_r and delimiter is None and (body := _numbers(remote, files, read, report)) is not None:
        return body
    if folder and is_named_slide(path):
        return Images(remote, report, folder).answer(read)
    if folder and is_named_matrix(path):
        return Cells(tenx.opened(remote, folder), report).answer(read)
    if is_named_zarr(path):
        return Cells(cells_zarr.opened(remote, files), report).answer(read)
    # Each other format is one file, and its library must not see the ones after it.
    remote.size = files[0][1][1]
    remote.seek(0)
    first = remote.read(16)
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


def _numbers(remote: Remote, folder: Sequence[tuple[str, Range]], read: Read, report: Report) -> bytes | None:
    """The answer about a genome or a volume, or None for another file. A page draws them itself."""
    files = [place for _, place in folder]
    file = files[0]
    remote.seek(file[0])
    first = remote.read(16)
    index = files[1] if has_index([path for path, _ in folder]) else None
    if alignments.is_alignments(remote, file, first):
        return alignments.Alignments(remote, file, index, report).answer(read)
    if variants.is_variants(remote, file, first):
        return variants.VariantFile(remote, file, index, report).answer(read)
    asked = read.about.labels if isinstance(read.about, InVolume) else ()
    has_mask = isinstance(read.about, InVolume) and read.about.has_mask
    slices = files[:-1] if has_mask else files
    if not slices or not (found := _volume(remote, slices)):
        return None
    if isinstance(read.about, InSlice):
        return slice_of(found, read.about, report)
    if not has_mask:
        return volume.answer(found, None, read, report)
    if dicom.is_dicom(remote, files[-1]):
        return volume.answer(found, dicom.mask_of(remote, files[-1], asked, found.frame), read, report)
    mask = _volume(remote, files[-1:])
    if mask is None:
        raise ReadError("unsupported", "layout")
    return volume.answer(found, volume.mask_of(mask, asked), read, report)


def _volume(remote: Remote, files: Sequence[Range]) -> volume.Volume | None:
    if nifti.is_nifti(remote, files[0]):
        return nifti.Nifti(remote, files[0])
    return dicom.Series(remote, files) if dicom.is_dicom(remote, files[0]) else None
