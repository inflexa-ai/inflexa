## Decisions

**No tool with the name of one question.** Each tool is for one shape of data, and the caller gives the place and the choice. The tools find nothing themselves: no compound, no variant, no lesion. The numbers of an ion depend on its range, thus the answer names the range.

**Three tools and not one.** An ion, a place of a genome, and a mask share no input. One tool with all of them has fields that exclude each other, and an agent then fills the wrong ones. A mass spectrometry run and a contact map stay together as signals, because the reader has the viewers for both, and the question is the same: how strong, and where.

**The reader decodes BGZF, BAM, VCF, and their indexes itself.** A decoder has no file and no `open`, because it is locked before it sees a byte. `htslib` opens its files itself, also its index, and gives no way to read from memory with an index. The formats are small and fixed. `samtools` and `bcftools` stay the oracle of the tests, through pysam. The count of a coverage is the one of `samtools depth`.

**DICOM pixels only plain or in RLE.** The JPEG forms need more libraries in C that decode hostile bytes. A run reads such a series.

**A slice for each file.** A series goes to the reader as one grant with all its slices. The alternative is a question in parts, but then no part knows if the slices are one block with even gaps, and a mask in another grid needs all of them.

**The size of a part comes from its mask, and the brightness from the scan.** The two can have different voxels. A resampled mask would have another size, thus nothing is resampled. Each voxel of the scan goes to the voxel of the mask that has its middle.

**An empty answer has a reason.** A place with no read can be of another assembly. A file with no variant does not say that somebody sequenced the place. A range with no peak can miss an ion by some ppm. The reader or the tool knows these facts, and the agent does not, thus the answer says them.

## Limits, measured

The service ran in its locked container, on one processor, with the files on the same machine.

| Question | Size | Time |
| --- | --- | --- |
| Coverage, 10 Mb | 30 reads over each base, 205 MB of the file | 3.0 s |
| Coverage, 3 Mb | 100 reads over each base, 206 MB of the file | 2.2 s |
| Coverage, 10 Mb | 100 reads over each base | refused, above 512 MiB of the file |
| Variants at 41 places | a VCF of 126 MB with 1 sample | 1.1 s |
| A CT with one lesion | 236 slices, 126 MB | 0.3 to 1.1 s |
| A CT with 100 organs | 512 × 512 × 600 voxels, 314 MB | 5 to 11 s |

The numbers are equal to known libraries on public files: `samtools depth` at 128 places of an exome, `bcftools` at 41 places, `cooler` for 84 parts of two maps, and `nibabel`, `highdicom`, and `scipy` for a CT with its segmentation and for a head with masks in the same grid, turned, coarser, and at an angle.

## Risks

- **An index can be older than its file, or of another one.** Its places would look empty. Thus the reader refuses an index that does not end at the last record of its file. No format has a link between an index and its file, thus the reader trusts an index that passes, as `samtools` does. This check reads the end of the file, and it takes 0.06 s for the index of an exome.
- **A file can have only stored chromatograms, with no scans.** The reader does not open it, as before. A run reads it.
- **The assembly comes from the length of chromosome 1.** A file with no such chromosome has the assembly null, and the agent asks.
