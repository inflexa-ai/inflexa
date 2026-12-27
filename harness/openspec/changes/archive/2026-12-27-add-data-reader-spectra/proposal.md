# Proposal

## Why

A mass spectrometer writes a run of thousands of spectra into one file of hundreds of megabytes. A person who gets such a file wants to see the run, one spectrum, and one ion. Today the app gives only a card with a download.

## What Changes

- The data reader opens mzML, mzXML, and Thermo `.raw` files with a new viewer, `spectra`.
- It gives the scans of the run, the points of one spectrum, and the intensity of one ion over the run.
- The contract names what a selection in this viewer records, so that a person can ask about a spectrum or a range of m/z.

## Capabilities

### New Capabilities

- `data-reader-spectra`: the facts and the reads of a run of a mass spectrometer, their bounds, and their refusals

### Modified Capabilities

None.

## Impact

- Code only in `images/data-reader/`. No new dependency: OpenReadout 0.4.0 (MIT or Apache-2.0) is in the image and reads the three formats.
- One public Thermo file of 134 kB goes into the tests. The terms of EMBL-EBI let anyone use it and share it.
- No new setting. The bounds of a read do not change.
- The viewer itself is a change in the apps. The kind of a selection that an app stores is a change in the harness.
