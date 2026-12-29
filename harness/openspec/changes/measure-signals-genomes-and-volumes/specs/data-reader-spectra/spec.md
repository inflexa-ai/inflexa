## ADDED Requirements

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
