## Why

A person asks "How does the peak at m/z 524.26 change over the run?", "Is exon 2 of TP53 covered in each sample?", or "How large is this lesion, and how bright is it?". Today the agent starts a run for each of these, and the answer comes minutes later. The data reader can give the numbers in seconds, beside the data.

## What Changes

- The data reader gets reads that give only numbers: `trace` for a run of a mass spectrometer, `pairs` for a contact map, `coverage` and `variants` for places of a genome, and `volume` for a part of a scan.
- The data reader opens BAM, VCF, NIfTI, and DICOM for these questions. A page still reads these files itself.
- The harness gets the script tools `measure_signal`, `measure_genome`, and `measure_volume`. They have the shape of `measure_rows`: where, by, and measure.
- A question to the data reader names one or more files, each with its root: a file with its index, the slices of a series, or a scan with its mask.
- A request to the reader can have 4 MB in place of 1 MB, and a grant 1,000 files in place of 200, because a series has one file for each slice.

## Capabilities

### New Capabilities
- `data-reader-genomes`: the coverage and the listed variants at places of a genome.
- `data-reader-volumes`: the size and the brightness of a part of a scan.

### Modified Capabilities
- `data-reader-spectra`: some ions over a run, as numbers.
- `data-reader-contacts`: the contacts between two places, as numbers.
- `data-reader-access`: the files that a read can use, and the size of a request.
- `script-tools`: the tools that ask for them.

## Impact

- `images/data-reader`: additive. The new libraries are pydicom (MIT) and scipy (BSD-3-Clause). A host needs the new image before it uses a harness with these tools.
- `harness`: the port `askDataReader` takes `files` in place of `root` and `file`. A host that gives it gets all tools.
- `cli`: it signs one grant for all files of a question.
- A proxy before the reader must permit a request of 4 MB.
