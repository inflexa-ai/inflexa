# Proposal

## Why

The scanners of 3DHISTECH are common in pathology, and they write a slide as an `.mrxs` file beside a folder of data files. No browser opens this format. The data reader takes only one file for each read, thus it cannot open such a slide either.

## What Changes

- The data reader opens a MIRAX slide (`.mrxs`), with colors or with fluorescence, in the viewer `tiles`. The facts and the read of this viewer do not change.
- A read can use more than one file of its grant. This is only so for a slide in a folder. For each other format, the reader still takes only the first file.
- The reader has its own parser for this format, because the library that reads the other images opens a folder only from a disk.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `data-reader-images`: the slide in a folder, its levels, its overlapping photos, and its refusals
- `data-reader-access`: which files of a grant a decoder can read

## Impact

- Code only in `images/data-reader/`. No new dependency: Pillow is in the image, and it decodes the stored pictures.
- No new setting. The bounds of a read do not change.
- `CONTRACT.md` names the format, and says that a grant for a slide has all files of the slide. The reader needs the settings and the index for each read, and a data file only for the pictures of the asked tiles.
- A host must give a grant with the `.mrxs` file first and then each file of its folder. This is a change in the hosts.
