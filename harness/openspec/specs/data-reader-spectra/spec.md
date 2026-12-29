# data-reader-spectra Specification

## Purpose
The data reader gives a viewer the run of a mass spectrometer in parts: the list of its scans, one spectrum, and one ion over the run.

## Requirements

### Requirement: The facts of a run

For an mzML, an mzXML, or a Thermo `.raw` file, the reader SHALL name the viewer `spectra` and give the count of the scans. It SHALL find the format from the content of the file. A file with no spectrum SHALL give 422 `unsupported`.

#### Scenario: A run in each format
- **WHEN** a client asks for the facts of an mzML, an mzXML, or a Thermo file
- **THEN** the answer names the viewer `spectra` and the count of the scans

#### Scenario: The facts of a large mzML
- **WHEN** an mzML or an mzXML of 40 MB has an index
- **THEN** the reader takes less than a tenth of the file for its facts, and for one spectrum

#### Scenario: A file with no spectrum
- **WHEN** an mzML has only chromatograms
- **THEN** the answer to the facts is 422 `unsupported`

### Requirement: The scans of a run

A read of the scans SHALL name the first scan and a count of 1 to 170,000. The answer SHALL have, for each scan in the order of the file, the number that the instrument gave, its level, its time in seconds, its total intensity, the intensity of its highest peak, and the m/z of its precursor. The answer SHALL have the count of all scans. The other reads take the place of a scan in the file, from 0.

#### Scenario: A read of one of the listed scans
- **WHEN** a client takes entry 2 of a list that starts at scan 5
- **THEN** a read of the spectrum of scan 7 gives the points of this entry

#### Scenario: Scans of two levels
- **WHEN** a run has full scans and fragment scans
- **THEN** each scan has the level, the time, the totals, and the precursor of the file

#### Scenario: A part of the scans
- **WHEN** a client asks for 10 scans from scan 5, and the run has 8
- **THEN** the answer has the last 3 scans and the count 8

#### Scenario: Values that the file does not have
- **WHEN** a scan has no time, no total, and no precursor
- **THEN** these values are `NaN` and never 0, and a level that the file does not have is 0

### Requirement: The points of a spectrum

A read of a spectrum SHALL name one scan by its place, and a range of m/z or `null` for all of it. The answer SHALL have the m/z as 64-bit floats and the intensity as 32-bit floats, in the order of the file, and SHALL say if the points are a profile or peaks. When the range has more points than the limit of the read, or than 400,000, the answer SHALL have the highest point of each of this many parts with an equal count of points, and it SHALL say how many points the range has.

#### Scenario: All peaks
- **WHEN** a spectrum has fewer points than the limit
- **THEN** the answer has each point of the file

#### Scenario: A range of m/z
- **WHEN** a read names the range from 200 to 300
- **THEN** the answer has only the points inside of it, with its edges

#### Scenario: More points than the limit
- **WHEN** a spectrum has 100,000 points and one high peak, and the limit is 1,000
- **THEN** the answer has 1,000 points, the high peak is one of them, and the header has both counts

#### Scenario: More points than an answer holds
- **WHEN** a spectrum has 450,000 points, and the limit is 500,000
- **THEN** the answer has 400,000 points and is not larger than 5 MB

#### Scenario: A scan that is not there
- **WHEN** a read names a scan after the last one
- **THEN** the answer is 404 `not_found`

### Requirement: One ion over the run

A read of an ion SHALL name a range of m/z and a level. The answer SHALL have, for each scan of this level, its place, its time, and the sum of the intensity in the range, with its edges. When a file has both a profile and the peaks of the instrument for a scan, the sum SHALL be the one of the peaks. A scan with no point in the range SHALL have 0.

#### Scenario: An ion in the full scans
- **WHEN** a client reads a range that holds one peak of each second full scan
- **THEN** the answer has each full scan, with the intensity of this peak or 0

#### Scenario: The whole range of a Thermo run
- **WHEN** a client reads the range of all m/z of the Thermo run of the tests, whose scans have a profile and peaks
- **THEN** each sum is the total intensity that the instrument stored in this file

#### Scenario: A level that the run does not have
- **WHEN** a client asks for level 3 of a run with the levels 1 and 2
- **THEN** the answer has no scan, and it is not an error

### Requirement: The bounds of a run

An mzML and an mzXML have the facts of a scan only beside its points, thus the list of the scans takes the whole file, and an ion takes it two times. When a read needs more than 512 MiB of a file, the answer SHALL be 422 `too-large`. A read of one spectrum SHALL NOT take the whole file when the file has an index.

#### Scenario: A list that needs too much
- **WHEN** an mzML of small spectra is larger than 512 MiB
- **THEN** the list of its scans is `too-large`, and its facts and a spectrum open

### Requirement: No wrong spectrum

The reader SHALL refuse with `unsupported` a spectrum that it cannot decode, whose points are in another file, or that is not of a mass spectrometer. It SHALL NOT answer with an empty spectrum in this case. A broken file SHALL give `unsupported` or `too-large`, and SHALL stop no read of another file.

#### Scenario: Points in another file
- **WHEN** a file of an imaging run (imzML) names another file for its points
- **THEN** the answer is 422 `unsupported`, and never an empty spectrum

#### Scenario: Points that unpack without end
- **WHEN** the points of a spectrum unpack to more than the spectrum says
- **THEN** the read is refused, or the answer has only the count of points that the spectrum says, within the memory of a decoder

#### Scenario: A file that is cut
- **WHEN** an mzML or an mzXML ends before its end mark
- **THEN** each read is 422 `unsupported`, and the spectra before the cut do not show as the whole run

#### Scenario: An index that leaves a scan out
- **WHEN** the index of an mzML or an mzXML has fewer scans than the file declares, or the file does not have a clear count and its first points in its first 4 MiB
- **THEN** the answer to the facts is 422 `unsupported`

#### Scenario: A spectrum that lost its points
- **WHEN** a spectrum says that it has 3 points, and the file has none for it
- **THEN** a read of it is 422 `unsupported`, and an ion over it is too

#### Scenario: A spectrum of an optical detector
- **WHEN** an mzML has a spectrum with wavelengths
- **THEN** a read of it is 422 `unsupported`

### Requirement: A list of spectra in text

The reader SHALL open an MGF file with the viewer `spectra`, and find it by its content. Each spectrum of the file SHALL be one scan. The level SHALL be the one of the file, or 2. The total and the highest intensity SHALL come from the points. The number SHALL be the one of the file, or the place from 1. The time in seconds and the precursor SHALL be the ones of the file, or `NaN`.

#### Scenario: Spectra with and without a number
- **WHEN** an MGF file has a spectrum with `SCANS`, `RTINSECONDS`, and `PEPMASS`, and one with only points
- **THEN** the first scan has these values, and the second one has its place from 1, the level 2, and `NaN` for the time and the precursor

#### Scenario: Points with a charge
- **WHEN** the lines of the points have a third value, or a sign after a number
- **THEN** the m/z and the intensity are the first two values of each line

#### Scenario: A list that is cut
- **WHEN** an MGF file ends inside a spectrum, or a line of points has no number
- **THEN** each read is 422 `unsupported`

### Requirement: Some ions over a run as numbers

A read `trace` SHALL name 0 to 50 ranges of m/z, a level, and 1 to 200 windows of time. It MAY name a part of the time and a range for the precursor. The reader SHALL go through each scan that fits, and never through a sample. The answer SHALL say how many scans the level has and how many fit.

#### Scenario: An ion over a run
- **WHEN** a client asks for a range of m/z over a Thermo, an mzML, or an mzXML file
- **THEN** the sum, the area, and the highest scan are the ones that the library of the format gives for the same scans

#### Scenario: A range with no peak
- **WHEN** no scan has a peak in a range
- **THEN** its count of scans is 0, its highest scan is null, and the answer names the highest peak near the range in the scan with the most signal

#### Scenario: A window with no scan
- **WHEN** the run has fewer scans than the read has windows
- **THEN** a window with no scan has null and never 0

### Requirement: The numbers of one ion

For each range of a `trace`, and for all peaks together, the answer SHALL have the count of the scans with a signal, the sum, the highest scan, the area over the time, the time at half height, and the mean of a scan in each window. An area SHALL be null when a scan has no time.

#### Scenario: The numbers of one ion
- **WHEN** an ion has a signal in some scans
- **THEN** the area is the integral of its intensity over the time in seconds, over all scans that fit
