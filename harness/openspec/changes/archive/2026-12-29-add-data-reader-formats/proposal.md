# Proposal

## Why

Many files of a project still show only a card with a download: a matrix folder of 10x, a run of a cytometer, the tables of a clinical trial, the images of older microscopes and scanners, a list of spectra, and a map of contacts. A browser cannot read them alone, or not in parts.

## What Changes

- **Cells:** the matrix folder of 10x, and FCS files. A matrix of 10x, also in HDF5, gets a map of its counts against its genes, thus it does not open with no map.
- **Tables:** SAS (SAS7BDAT, XPT), SPSS (SAV, ZSAV), and Stata (DTA). A column can have a label, and labels for its values.
- **Images:** Zeiss LSM, PerkinElmer QPTIFF, Leica SCN, and the gels of Bio-Rad (SCN).
- **Spectra:** MGF.
- **Contacts:** a new viewer for COOL and MCOOL, with one read.
- The contract gets the new fields and the new read. Each is additive.

## Capabilities

### New Capabilities

- `data-reader-contacts`: the facts and the read of a map of contacts, its bounds, and its refusals

### Modified Capabilities

- `data-reader-cells`: the matrix folder of 10x, FCS, and the made map of a 10x matrix
- `data-reader-tables`: the data files of SAS, SPSS, and Stata
- `data-reader-images`: LSM, QPTIFF, and both kinds of SCN
- `data-reader-spectra`: MGF
- `data-reader-access`: a read of a matrix folder uses its three files

## Impact

- Code only in `images/data-reader/`. One new library, `pyreadstat` 1.3.9 (Apache-2.0, with ReadStat, MIT), and `narwhals` (MIT), which it needs. No other library reads the files of all three programs without pandas.
- The apps must ask the reader for the new extensions, and a grant for a matrix folder holds its three files. Both are changes of the apps and the hosts.
- No new setting. The bounds of a read do not change.
