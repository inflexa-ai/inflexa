## ADDED Requirements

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
