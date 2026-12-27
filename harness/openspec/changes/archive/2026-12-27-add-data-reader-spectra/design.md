# Design

## Context

See `proposal.md` for the reason. OpenReadout 0.4.0 reads mzML, mzXML, and Thermo `.raw` through one file object. The page about the viewer had the yes of the lane on 2026-12-27: a run above, the selected spectrum below, and one ion in the place of the total.

### Measured on a laptop, 2026-12-27

One run of a Q Exactive with 14,431 scans, in two formats: Zenodo record 3666069, CC BY 4.0. No network.

| Read | Thermo `.raw`, 142 MB | mzML, 100 MB |
| --- | --- | --- |
| Open | 0.04 s, 10 MB of the file | 0.01 s, 3 MB |
| List of the scans | 0.11 s, 9 MB | 0.58 s, 99 MB |
| 400 spectra | 0.16 s, 6 MB | 0.14 s, not measured alone |

### The result, measured through the service on 2026-12-27

The storage was simulated with 20 ms for each request and 625 Mbit/s. Each value is one run on a laptop. No real cloud ran.

| Read | Thermo `.raw`, 142 MB | mzML, 100 MB |
| --- | --- | --- |
| Facts | 0.8 s, 24 MB | 0.5 s, 6 MB |
| List of the scans | 0.9 s, 24 MB | 3.1 s, 105 MB |
| One spectrum | 0.8 s, 24 MB | 0.5 s, 6 MB |
| One ion over 1,350 full scans | 3.5 s, 149 MB | 5.3 s, 205 MB |

The memory was at most 176 MiB. The number, the level, the time, the totals, and the precursor of each scan are equal in the two formats, and so is the ion. `pyteomics` 4 reads the mzML with the same values, the same points in three spectra, and the same ion.

## Goals / Non-Goals

**Goals:** the three reads of the page, with the numbers of the file.

**Non-Goals:** the traces of pumps and optical detectors, ion mobility, mzML in gzip or in HDF5, MGF, a list of the instrument settings, and the folders of Bruker, Agilent, Waters, and Sciex.

## Decisions

### 1. The facts hold only the count

The page had the levels and the times of the run in the facts. In an mzML they need the whole file, and the viewer reads the list of the scans at once after the facts, which has both. Thus the facts give the count, from the index of the file. The facts and a single spectrum then also open for a file that is too large for the list.

### 2. The list comes as text, and becomes small rows at once

The library gives the scans as one JSON text of 430 to 750 bytes for each scan. A dictionary for each scan takes some kilobytes. The reader makes a small row of each scan while Python reads the text. Thus the memory is about the text.

### 3. An ion uses the peaks of the instrument

A Thermo scan often has a profile and the peaks. The sum of a profile depends on the distance of its points, and the sum of the peaks does not. In the file of the tests, the sum of all peaks of a scan is the total that the instrument stored. A file with a profile only gives the sum of its points, and the contract says so.

### 4. The highest point of each part

A line through each tenth point can lose the peak that a person looks for. Thus a part gives its highest point. The parts have equal counts of points, as the entries of a map of cells do.

### 5. A run that is cut or imaging is refused before the library opens it

For a cut file the library gives the spectra before the cut, and only a note says so. For an imaging run it gives each spectrum with no point. Both look like a good run. The reader looks for the end mark of the file, and for the terms of an imaging run in its first 256 KiB. The library also takes a broken index as it is, thus the reader compares its count with the one that the mzML declares. It refuses a spectrum with no point when the file says that it has some.

### 6. What a selection records

`{ scan, number, mz }`: the place of the scan in the file, which a read takes, the number of the instrument, which a person and other tools know, and the range of m/z or `null`. The harness has the kinds `image`, `volume`, and `cells` for a named region (`contracts/file-regions.ts`). A kind `spectrum` with these three members is its own change there.

## Risks / Trade-offs

- [A run in mzML above 512 MiB has no list] → The answer is `too-large`. The Thermo file of the same run opens. A second step can use the totals that some files store in one place.
- [An ion of an mzML reads the file two times, thus it stops at 256 MiB] → The library has the level of a scan only in its list. One pass over all spectra takes 4.5 s of work for 100 MB, because it also decodes the fragments, and that would reach the limit of 20 s at about the same size.
- [An ion takes seconds in a long run] → The read has the limit of 20 s, and then gives `too-large`.
- [The list uses a call of the library that is not public] → The version is fixed, and each test of the list goes through it.
